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

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };

function decodeXml(text: string): string {
    return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (whole, entity: string) => {
        if (entity.startsWith("#x")) { return String.fromCodePoint(Number.parseInt(entity.slice(2), 16)); }
        if (entity.startsWith("#")) { return String.fromCodePoint(Number.parseInt(entity.slice(1), 10)); }
        return XML_ENTITIES[entity] ?? whole;
    });
}

type XmlToken =
    | { kind: "open"; name: string; attrs: Record<string, string>; selfClosing: boolean }
    | { kind: "close"; name: string }
    /** Character data: text (entities decoded) or a CDATA section */
    | { kind: "text"; text: string }
    /** Comment, processing instruction or declaration */
    | { kind: "other" };

// Sticky: each matches only where the tokenizer is (lastIndex), so none scans ahead.
const OPEN_TAG_NAME = /<([^\s/>]+)/y;
const OPEN_TAG_ATTR = /\s+([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
const OPEN_TAG_END = /\s*(\/?)>/y;
const CLOSE_TAG = /<\/([^\s>]+)\s*>/y;

function stickyMatch(pattern: RegExp, xml: string, pos: number): RegExpExecArray | null {
    pattern.lastIndex = pos;
    return pattern.exec(xml);
}

/** start...end at pos (end being the first one after start): what is between, and where it ends. */
function delimited(xml: string, pos: number, start: string, end: string): { inner: string; next: number } | null {
    if (!xml.startsWith(start, pos)) { return null; }
    const close = xml.indexOf(end, pos + start.length);
    return close < 0 ? null : { inner: xml.slice(pos + start.length, close), next: close + end.length };
}

/** An opening or self-closing tag at pos: <name attr="value" attr='value' ... /> */
function openTagAt(xml: string, pos: number): { token: XmlToken; next: number } | null {
    const name = stickyMatch(OPEN_TAG_NAME, xml, pos);
    if (!name) { return null; }
    const attrs: Record<string, string> = {};
    let next = pos + name[0].length;
    for (let attr = stickyMatch(OPEN_TAG_ATTR, xml, next); attr; attr = stickyMatch(OPEN_TAG_ATTR, xml, next)) {
        attrs[attr[1]] = decodeXml(attr[2] ?? attr[3]);
        next += attr[0].length;
    }
    const end = stickyMatch(OPEN_TAG_END, xml, next);
    if (!end) { return null; }
    return { token: { kind: "open", name: name[1], attrs, selfClosing: !!end[1] }, next: next + end[0].length };
}

/** The markup at pos, which is a "<"; null if it isn't well-formed (the "<" is then dropped). */
function markupAt(xml: string, pos: number): { token: XmlToken; next: number } | null {
    const ignored = delimited(xml, pos, "<!--", "-->") ?? delimited(xml, pos, "<?", "?>");
    if (ignored) { return { token: { kind: "other" }, next: ignored.next }; }
    const cdata = delimited(xml, pos, "<![CDATA[", "]]>");
    if (cdata) { return { token: { kind: "text", text: cdata.inner }, next: cdata.next }; }
    const declaration = delimited(xml, pos, "<!", ">");
    if (declaration) { return { token: { kind: "other" }, next: declaration.next }; }
    const close = stickyMatch(CLOSE_TAG, xml, pos);
    if (close) { return { token: { kind: "close", name: close[1] }, next: pos + close[0].length }; }
    return openTagAt(xml, pos);
}

/** The tokens of xml, in order; a "<" that starts no well-formed markup is skipped. */
function* xmlTokens(xml: string): Generator<XmlToken> {
    let pos = 0;
    while (pos < xml.length) {
        if (xml[pos] === "<") {
            const markup = markupAt(xml, pos);
            if (markup) { yield markup.token; }
            pos = markup ? markup.next : pos + 1;
        } else {
            const end = xml.indexOf("<", pos);
            const next = end < 0 ? xml.length : end;
            yield { kind: "text", text: decodeXml(xml.slice(pos, next)) };
            pos = next;
        }
    }
}

/** Applies a token to the elements being built; stack[0] is the document, the last one the open element. */
function addToken(stack: XmlElement[], token: XmlToken): void {
    const top = stack.at(-1);
    if (token.kind === "open") {
        const element: XmlElement = { name: token.name, attrs: token.attrs, children: [], text: "" };
        top.children.push(element);
        if (!token.selfClosing) { stack.push(element); }
    } else if (token.kind === "close") {
        if (top.name !== token.name || stack.length === 1) { throw new Error(`malformed XML: unexpected </${token.name}>`); }
        stack.pop();
    } else if (token.kind === "text") {
        top.text += token.text;
    }
}

/** Just enough XML for a xar TOC: elements, attributes, text; no namespaces or DTDs. */
export function parseXml(xml: string): XmlElement {
    const root: XmlElement = { name: "", attrs: {}, children: [], text: "" };
    const stack = [root];
    for (const token of xmlTokens(xml)) { addToken(stack, token); }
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
    const valid = radix === 8 ? /^[0-7]+$/ : /^\d+$/;
    if (!valid.test(trimmed)) { throw new Error(`invalid number ${JSON.stringify(text)} in pkg`); }
    const value = Number.parseInt(trimmed, radix);
    // Only digits: a number that isn't a safe integer is too large
    if (value > Number.MAX_SAFE_INTEGER) { throw new Error(`number ${trimmed} too large in pkg`); }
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

type CpioEntry = { name: string; mode: number; size: number };

/**
 * The members of the cpio archive, in order, up to its trailer. Whatever the loop body leaves
 * unread of a member's data is skipped before the next member's header is read.
 */
function cpioEntries(cpio: StreamReader): AsyncIterable<CpioEntry> {
    let dataEnd = cpio.pos; // where the data of the member before ends
    const next = async (): Promise<IteratorResult<CpioEntry, undefined>> => {
        await cpio.skip(dataEnd - cpio.pos, "cpio archive");
        const header = await cpio.readExactly(CPIO_HEADER_SIZE, "cpio archive");
        const magic = header.toString("latin1", 0, 6);
        if (magic !== "070707") { throw new Error(`bad cpio magic ${JSON.stringify(magic)}`); }
        const mode = parseIntStrict(header.toString("latin1", 18, 24), 8);
        const nameSize = parseIntStrict(header.toString("latin1", 59, 65), 8);
        const size = parseIntStrict(header.toString("latin1", 65, 76), 8);
        const nameBytes = await cpio.readExactly(nameSize, "cpio archive");
        const name = nameBytes.subarray(0, Math.max(nameSize - 1, 0)).toString("utf8");
        if (name === "TRAILER!!!") { return { done: true, value: undefined }; }
        dataEnd = cpio.pos + size;
        return { done: false, value: { name, mode, size } };
    };
    return { [Symbol.asyncIterator]: () => ({ next }) };
}

async function extractCpio(cpio: StreamReader, outDir: string, prefixes: readonly string[]): Promise<string[]> {
    const extracted: string[] = [];
    for await (const { name, mode, size } of cpioEntries(cpio)) {
        const rel = name.startsWith("./") ? name.slice(2) : name;
        const target = wanted(rel, prefixes) && (mode & S_IFMT) === S_IFREG ? insideDir(outDir, rel) : null;
        if (target) {
            await mkdir(path.dirname(target), { recursive: true });
            const file = await open(target, "w");
            try {
                for await (const data of cpio.piecesExactly(size, "cpio archive", CHUNK)) {
                    await file.write(data);
                }
            } finally {
                await file.close();
            }
            extracted.push(rel);
        }
    }
    return extracted;
}

// --- xar -------------------------------------------------------------------------------------

/** The payload's bytes: first (already read), then the rest of its length from reader. */
async function* payloadChunks(reader: StreamReader, first: Buffer, length: number, progress?: ProgressCallback): AsyncGenerator<Buffer> {
    yield first;
    let done = first.length;
    for await (const chunk of reader.pieces(length - first.length, CHUNK)) {
        done += chunk.length;
        progress?.(done, length);
        yield chunk;
    }
    if (done < length) { throw new Error("truncated payload"); }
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
