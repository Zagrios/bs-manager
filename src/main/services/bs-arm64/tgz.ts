import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { StreamReader } from "./stream-reader";

/**
 * Read one regular file out of a gzip-compressed tar stream (e.g. an npm/UPM package .tgz),
 * front to back, stopping once it is found. Handles ustar prefixes, pax and GNU long names.
 */

const BLOCK = 512;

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

/** The content of the member named memberName, or null if the archive has none. */
export async function readTgzMember(source: AsyncIterable<Buffer | Uint8Array | string>, memberName: string): Promise<Buffer | null> {
    const gunzip = createGunzip();
    const input = Readable.from(source);
    input.on("error", error => gunzip.destroy(error));
    input.pipe(gunzip);
    const tar = new StreamReader(gunzip);
    try {
        let longName: string | undefined;
        for (;;) {
            const block = await tar.read(BLOCK);
            if (block.length === 0) { return null; } // end without end-of-archive blocks
            if (block.length < BLOCK) { throw new Error("unexpected end of tar archive"); }
            if (isZeroBlock(block)) { return null; }
            if (!checksumOk(block)) { throw new Error("bad tar header checksum"); }

            const size = tarNumber(block, 124, 12);
            const type = String.fromCharCode(block[156] || 0x30);
            const padded = Math.ceil(size / BLOCK) * BLOCK;

            if (type === "x" || type === "L") { // name of the next member
                const data = await tar.readExactly(padded, "tar archive");
                longName = type === "x"
                    ? paxPath(data.subarray(0, size)) ?? longName
                    : cString(data, 0, size);
                continue;
            }
            const ustar = block.toString("latin1", 257, 262) === "ustar";
            const prefix = ustar ? cString(block, 345, 155) : "";
            let name = longName ?? (prefix ? `${prefix}/${cString(block, 0, 100)}` : cString(block, 0, 100));
            longName = undefined;
            name = name.replace(/\/+$/, "");

            if (name === memberName && (type === "0" || type === "7")) {
                return await tar.readExactly(size, "tar archive");
            }
            await tar.skip(padded, "tar archive");
        }
    } finally {
        gunzip.destroy();
        await tar.close();
        input.destroy();
    }
}
