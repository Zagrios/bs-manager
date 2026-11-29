import { mkdir, open } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { StreamReader } from "./stream-reader";

/**
 * gzip-compressed tar streams, read front to back: one regular file out of a package .tgz (Unity's
 * OpenXR package), or every file of a runtime release tarball. Handles ustar prefixes, pax and
 * GNU long names.
 */

const BLOCK = 512;

type TarSource = AsyncIterable<Buffer | Uint8Array | string>;

/** A tar member; its data follows it in the stream. */
type TarEntry = {
    name: string;
    /** Type flag: "0" file, "5" directory, "1" hard link, "2" symlink, ... */
    type: string;
    size: number;
};

function cString(block: Buffer, start: number, length: number): string {
    const field = block.subarray(start, start + length);
    const end = field.indexOf(0);
    return field.toString("utf8", 0, end < 0 ? field.length : end);
}

function tarNumber(block: Buffer, start: number, length: number): number {
    const field = block.subarray(start, start + length);
    if (field[0] & 0x80) { // GNU base-256
        let value = 0;
        for (let i = 1; i < field.length; i++) { value = value * 256 + field[i]; }
        if (field[0] & 0x40 || !Number.isSafeInteger(value)) { throw new Error("invalid tar size"); }
        return value;
    }
    const text = field.toString("latin1").replace(/[\0 ]+$/, "").trim();
    if (!text) { return 0; }
    if (!/^[0-7]+$/.test(text)) { throw new Error(`invalid tar header number ${JSON.stringify(text)}`); }
    return parseInt(text, 8);
}

function isZeroBlock(block: Buffer): boolean {
    return block.every(byte => byte === 0);
}

function checksumOk(block: Buffer): boolean {
    const expected = tarNumber(block, 148, 8);
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) { sum += i >= 148 && i < 156 ? 0x20 : block[i]; }
    return sum === expected;
}

function paxPath(records: Buffer): string | undefined {
    let found: string | undefined;
    let pos = 0;
    while (pos < records.length) {
        const space = records.indexOf(0x20, pos);
        if (space < 0) { break; }
        const length = parseInt(records.toString("latin1", pos, space), 10);
        if (!length || length < 0) { break; }
        const record = records.toString("utf8", space + 1, pos + length - 1);
        const eq = record.indexOf("=");
        if (eq > 0 && record.slice(0, eq) === "path") { found = record.slice(eq + 1); }
        pos += length;
    }
    return found;
}

function isRegularFile(type: string): boolean {
    return type === "0" || type === "7";
}

/**
 * Calls visit for every member of the archive, in order, until it returns true. visit may read
 * the member's data from tar (at most entry.size bytes); the rest is skipped afterwards.
 */
async function walkTgz(source: TarSource, visit: (entry: TarEntry, tar: StreamReader) => Promise<boolean>): Promise<void> {
    const gunzip = createGunzip();
    const input = Readable.from(source);
    input.on("error", error => gunzip.destroy(error));
    input.pipe(gunzip);
    const tar = new StreamReader(gunzip);
    try {
        let longName: string | undefined;
        for (;;) {
            const block = await tar.read(BLOCK);
            if (block.length === 0) { return; } // end without end-of-archive blocks
            if (block.length < BLOCK) { throw new Error("unexpected end of tar archive"); }
            if (isZeroBlock(block)) { return; }
            if (!checksumOk(block)) { throw new Error("bad tar header checksum"); }

            const size = tarNumber(block, 124, 12);
            const type = String.fromCodePoint(block[156] || 0x30);
            const padded = Math.ceil(size / BLOCK) * BLOCK;

            if (type === "x" || type === "L") { // name of the next member
                const data = await tar.readExactly(padded, "tar archive");
                longName = type === "x"
                    ? paxPath(data.subarray(0, size)) ?? longName
                    : cString(data, 0, size);
                continue;
            }
            if (type === "g") { // pax global header: nothing we use
                await tar.skip(padded, "tar archive");
                continue;
            }
            const ustar = block.toString("latin1", 257, 262) === "ustar";
            const prefix = ustar ? cString(block, 345, 155) : "";
            const name = (longName ?? (prefix ? `${prefix}/${cString(block, 0, 100)}` : cString(block, 0, 100))).replace(/\/+$/, "");
            longName = undefined;

            const start = tar.pos;
            if (await visit({ name, type, size }, tar)) { return; }
            await tar.skip(padded - (tar.pos - start), "tar archive");
        }
    } finally {
        gunzip.destroy();
        await tar.close();
        input.destroy();
    }
}

/** The content of the member named memberName, or null if the archive has none. */
export async function readTgzMember(source: TarSource, memberName: string): Promise<Buffer | null> {
    let found: Buffer | null = null;
    await walkTgz(source, async (entry, tar) => {
        if (entry.name !== memberName || !isRegularFile(entry.type)) { return false; }
        found = await tar.readExactly(entry.size, "tar archive");
        return true;
    });
    return found;
}

/**
 * The member's path relative to the output dir, or an error message: only plain relative paths,
 * so nothing is written outside the output dir.
 */
function safeRelativePath(name: string): string {
    const rel = name.replace(/^(\.\/)+/, "");
    const parts = rel.split("/");
    if (!rel || rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || rel.includes("\\") || rel.includes("\0")
        || parts.some(part => part === ".." || part === "." || part === "")) {
        throw new Error(`unsafe path in tar archive: ${JSON.stringify(name)}`);
    }
    return rel;
}

/**
 * Unpacks every regular file and directory of a .tgz into outDir (created if needed) and returns
 * the files' relative paths. The archive is untrusted: absolute paths, "..", links and special
 * files make it fail; so does a file that is in the archive twice. Files get mode 0644.
 */
export async function extractTgz(source: TarSource, outDir: string): Promise<string[]> {
    const root = path.resolve(outDir);
    await mkdir(root, { recursive: true });
    const files: string[] = [];
    const seen = new Set<string>();
    await walkTgz(source, async (entry, tar) => {
        if (entry.type === "5" && /^(\.\/?)?$/.test(entry.name)) { return false; } // the archive's root, "./"
        const rel = safeRelativePath(entry.name);
        if (entry.type === "5") {
            await mkdir(path.join(root, ...rel.split("/")), { recursive: true });
            return false;
        }
        if (!isRegularFile(entry.type)) {
            throw new Error(`unsupported member in tar archive (type ${JSON.stringify(entry.type)}): ${JSON.stringify(entry.name)}`);
        }
        if (seen.has(rel)) { throw new Error(`duplicate member in tar archive: ${JSON.stringify(entry.name)}`); }
        seen.add(rel);
        const target = path.join(root, ...rel.split("/"));
        await mkdir(path.dirname(target), { recursive: true });
        // "wx": never through a file or link that is already there
        const handle = await open(target, "wx", 0o644);
        try {
            let left = entry.size;
            while (left > 0) {
                const data = await tar.readSome(Math.min(left, 1 << 20));
                if (!data.length) { throw new Error("unexpected end of tar archive"); }
                await handle.write(data);
                left -= data.length;
            }
        } finally {
            await handle.close();
        }
        files.push(rel);
        return false;
    });
    return files;
}
