import { mkdir, open } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { createUnzip, inflateSync } from "node:zlib";
import { StreamReader } from "./stream-reader";

/**
 * Stream-extract files from a Unity macOS target-support .pkg: a xar archive whose "Payload" is a
 * gzip-compressed odc cpio archive. Only the requested files are written, so the ~500 MB package
 * never has to be unpacked. Port of bs-arm64's unity_pkg.py.
 */

const CHUNK = 1 << 20;
const XAR_HEADER_SIZE = 28;
const CPIO_HEADER_SIZE = 76;
const S_IFMT = 0o170000;
const S_IFREG = 0o100000;

export type ProgressCallback = (done: number, total: number) => void;

// --- xar table of contents (XML) ------------------------------------------------------------

type XmlElement = { name: string; attrs: Record<string, string>; children: XmlElement[]; text: string };

const XML_TOKEN = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<![^>]*>|<\/([^\s>]+)\s*>|<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
const XML_ATTR = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };

function decodeXml(text: string): string {
    return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, entity: string) => {
        if (entity.startsWith("#x")) { return String.fromCodePoint(parseInt(entity.slice(2), 16)); }
        if (entity.startsWith("#")) { return String.fromCodePoint(parseInt(entity.slice(1), 10)); }
        return XML_ENTITIES[entity] ?? whole;
    });
}

/** Just enough XML for a xar TOC: elements, attributes, text; no namespaces or DTDs. */
export function parseXml(xml: string): XmlElement {
    const root: XmlElement = { name: "", attrs: {}, children: [], text: "" };
    const stack = [root];
    for (const match of xml.matchAll(XML_TOKEN)) {
        const [, cdata, closing, opening, attrText, selfClosing, text] = match;
        const top = stack[stack.length - 1];
        if (opening) {
            const attrs: Record<string, string> = {};
            for (const [, key, double, single] of (attrText ?? "").matchAll(XML_ATTR)) {
                attrs[key] = decodeXml(double ?? single);
            }
            const element: XmlElement = { name: opening, attrs, children: [], text: "" };
            top.children.push(element);
            if (!selfClosing) { stack.push(element); }
        } else if (closing) {
            if (top.name !== closing || stack.length === 1) { throw new Error(`malformed XML: unexpected </${closing}>`); }
            stack.pop();
        } else if (cdata !== undefined) {
            top.text += cdata;
        } else if (text !== undefined) {
            top.text += decodeXml(text);
        }
    }
    if (stack.length !== 1 || root.children.length !== 1) { throw new Error("malformed XML"); }
    return root.children[0];
}

function* iterElements(element: XmlElement, name: string): Generator<XmlElement> {
    if (element.name === name) { yield element; }
    for (const child of element.children) { yield* iterElements(child, name); }
}

function findChild(element: XmlElement, childPath: string): XmlElement | undefined {
    let node: XmlElement | undefined = element;
    for (const part of childPath.split("/")) {
        node = node?.children.find(child => child.name === part);
    }
    return node;
}

/** Offset (in the heap), length and encoding of the Payload entry. */
export function findPayload(tocXml: string): { offset: number; length: number; encoding: string } {
    for (const file of iterElements(parseXml(tocXml), "file")) {
        const name = findChild(file, "name")?.text;
        if (name === "Payload" || name === "Payload~") {
            const offset = findChild(file, "data/offset")?.text;
            const length = findChild(file, "data/length")?.text;
            const encoding = findChild(file, "data/encoding");
            if (offset === undefined || length === undefined || !encoding) {
                throw new Error("incomplete Payload entry in pkg");
            }
            return { offset: parseIntStrict(offset), length: parseIntStrict(length), encoding: encoding.attrs.style ?? "" };
        }
    }
    throw new Error("no Payload in pkg");
}

function parseIntStrict(text: string, radix = 10): number {
    const trimmed = text.trim();
    const valid = radix === 8 ? /^[0-7]+$/ : /^[0-9]+$/;
    if (!valid.test(trimmed)) { throw new Error(`invalid number ${JSON.stringify(text)} in pkg`); }
    const value = parseInt(trimmed, radix);
    if (!Number.isSafeInteger(value)) { throw new Error(`number ${trimmed} too large in pkg`); }
    return value;
}

// --- cpio (odc) ------------------------------------------------------------------------------

/** Whether the cpio member rel is one of the wanted paths (prefix match, like bs-arm64). */
function wanted(rel: string, prefixes: readonly string[]): boolean {
    return prefixes.some(prefix => rel.startsWith(prefix));
}

/** Where rel goes in dir; null if it would end up outside (a "../" in an untrusted archive). */
function insideDir(dir: string, rel: string): string | null {
    const root = path.resolve(dir);
    const target = path.resolve(root, rel);
    return target.startsWith(root + path.sep) ? target : null;
}

async function extractCpio(cpio: StreamReader, outDir: string, prefixes: readonly string[]): Promise<string[]> {
    const extracted: string[] = [];
    for (;;) {
        const header = await cpio.readExactly(CPIO_HEADER_SIZE, "cpio archive");
        const magic = header.toString("latin1", 0, 6);
        if (magic !== "070707") { throw new Error(`bad cpio magic ${JSON.stringify(magic)}`); }
        const mode = parseIntStrict(header.toString("latin1", 18, 24), 8);
        const nameSize = parseIntStrict(header.toString("latin1", 59, 65), 8);
        const fileSize = parseIntStrict(header.toString("latin1", 65, 76), 8);
        const nameBytes = await cpio.readExactly(nameSize, "cpio archive");
        const name = nameBytes.subarray(0, Math.max(nameSize - 1, 0)).toString("utf8");
        if (name === "TRAILER!!!") { return extracted; }

        const rel = name.startsWith("./") ? name.slice(2) : name;
        const target = wanted(rel, prefixes) && (mode & S_IFMT) === S_IFREG ? insideDir(outDir, rel) : null;
        if (!target) {
            await cpio.skip(fileSize, "cpio archive");
            continue;
        }
        await mkdir(path.dirname(target), { recursive: true });
        const file = await open(target, "w");
        try {
            let left = fileSize;
            while (left > 0) {
                const data = await cpio.readSome(Math.min(left, CHUNK));
                if (!data.length) { throw new Error("unexpected end of cpio archive"); }
                await file.write(data);
                left -= data.length;
            }
        } finally {
            await file.close();
        }
        extracted.push(rel);
    }
}

// --- xar -------------------------------------------------------------------------------------

/** The payload's bytes: first (already read), then the rest of its length from reader. */
async function* payloadChunks(reader: StreamReader, first: Buffer, length: number, progress?: ProgressCallback): AsyncGenerator<Buffer> {
    yield first;
    let left = length - first.length;
    while (left > 0) {
        const chunk = await reader.readSome(Math.min(CHUNK, left));
        if (!chunk.length) { throw new Error("truncated payload"); }
        left -= chunk.length;
        progress?.(length - left, length);
        yield chunk;
    }
}

/**
 * Writes the regular files whose path (without "./") starts with one of paths into outDir.
 * Returns the extracted paths; progress(bytes of the payload read, payload size) is called as the
 * payload streams. Throws an Error if the source isn't such a package or ends early.
 */
export async function extractUnityPkg(
    source: AsyncIterable<Buffer | Uint8Array | string>,
    outDir: string,
    paths: readonly string[],
    progress?: ProgressCallback,
): Promise<string[]> {
    const reader = new StreamReader(source);
    const unzip = createUnzip({ chunkSize: 256 * 1024 }); // larger chunks than the 16 KB default: 3x faster on the 500 MB package
    try {
        const header = await reader.read(XAR_HEADER_SIZE);
        if (header.length < XAR_HEADER_SIZE || header.toString("latin1", 0, 4) !== "xar!") {
            throw new Error("not a xar archive");
        }
        const headerSize = header.readUInt16BE(4);
        const tocLength = Number(header.readBigUInt64BE(8));
        if (headerSize < XAR_HEADER_SIZE || !Number.isSafeInteger(tocLength)) { throw new Error("invalid xar header"); }
        await reader.readExactly(headerSize - XAR_HEADER_SIZE, "xar archive");
        const toc = inflateSync(await reader.readExactly(tocLength, "xar archive")).toString("utf8");
        const { offset, length, encoding } = findPayload(toc);
        await reader.skipTo(headerSize + tocLength + offset, "xar archive");

        // The xar entry is either compressed by xar itself or stored raw; Unity stores a
        // gzip-compressed cpio raw ("application/octet-stream"). Both inflate the same way.
        const first = await reader.read(Math.min(2, length));
        if (!encoding.includes("gzip") && !encoding.includes("zlib") && !(first[0] === 0x1f && first[1] === 0x8b)) {
            throw new Error(`unsupported payload encoding ${encoding}`);
        }

        const input = Readable.from(payloadChunks(reader, first, length, progress));
        input.on("error", error => unzip.destroy(error));
        input.pipe(unzip);
        return await extractCpio(new StreamReader(unzip), outDir, paths);
    } finally {
        unzip.destroy();
        await reader.close();
    }
}
