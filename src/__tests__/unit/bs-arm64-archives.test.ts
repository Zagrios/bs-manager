import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { gunzipSync, gzipSync } from "node:zlib";
import { patchUnityOpenXr } from "main/services/bs-arm64/openxr-patch";
import { extractTgz, readTgzMember } from "main/services/bs-arm64/tgz";
import { extractUnityPkg, findPayload, parseXml } from "main/services/bs-arm64/unity-pkg";
import { cpio, gnuTgz, openxrDll, tgz, unityPkg, xarPkg } from "../bs-arm64-fixture";

/** The bytes in chunks of the given size, as a download or file stream delivers them */
function chunked(data: Buffer, size = 7): Readable {
    const chunks: Buffer[] = [];
    for (let i = 0; i < data.length; i += size) { chunks.push(data.subarray(i, i + size)); }
    return Readable.from(chunks);
}

describe("Unity .pkg extraction", () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), "bs-arm64-pkg-")); });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("extracts only the wanted regular files and reports progress", async () => {
        const payload = gzipSync(cpio({ "./Variations/a/UnityPlayer.dll": "player", "./Variations/b/x.dll": "x" }));
        const progress: [number, number][] = [];
        const got = await extractUnityPkg(chunked(xarPkg(payload)), dir, ["Variations/a/"], (done, total) => progress.push([done, total]));
        expect(got).toEqual(["Variations/a/UnityPlayer.dll"]);
        expect(readFileSync(path.join(dir, "Variations/a/UnityPlayer.dll"), "utf8")).toBe("player");
        expect(existsSync(path.join(dir, "Variations/b"))).toBe(false);
        expect(progress[progress.length - 1]).toEqual([payload.length, payload.length]);
    });

    it("handles large members across many chunks", async () => {
        const big = Buffer.alloc(3 * 1024 * 1024 + 5, 0xab);
        const pkg = unityPkg({ "./V/big.dll": big, "./V/small.dll": "s" });
        await extractUnityPkg(chunked(pkg, 65536), dir, ["V/"]);
        expect(readFileSync(path.join(dir, "V/big.dll")).equals(big)).toBe(true);
        expect(readFileSync(path.join(dir, "V/small.dll"), "utf8")).toBe("s");
    });

    it("rejects what is not a pkg", async () => {
        await expect(extractUnityPkg(chunked(Buffer.from(`<html>404 Not Found</html>${"\0".repeat(32)}`)), dir, ["x"])).rejects.toThrow("not a xar archive");
        await expect(extractUnityPkg(chunked(Buffer.from("short")), dir, ["x"])).rejects.toThrow("not a xar archive");
    });

    it("rejects a pkg without Payload, or with a payload that isn't gzip", async () => {
        await expect(extractUnityPkg(chunked(xarPkg(gzipSync(cpio({})), { name: "Other" })), dir, ["x"])).rejects.toThrow("no Payload in pkg");
        await expect(extractUnityPkg(chunked(xarPkg(cpio({}))), dir, ["x"])).rejects.toThrow("unsupported payload encoding");
    });

    it("rejects a truncated package", async () => {
        const pkg = unityPkg({ "./V/a.dll": Buffer.alloc(100000, 1) });
        await expect(extractUnityPkg(chunked(pkg.subarray(0, pkg.length - 5000), 4096), dir, ["V/"])).rejects.toThrow();
    });

    it("never writes outside the output dir", async () => {
        const pkg = unityPkg({ "./V/../../escaped.dll": "evil", "./V/ok.dll": "ok" });
        expect(await extractUnityPkg(chunked(pkg), path.join(dir, "out"), ["V/"])).toEqual(["V/ok.dll"]);
        expect(existsSync(path.join(dir, "escaped.dll"))).toBe(false);
    });

    it("finds Payload in a nested table of contents", () => {
        const toc = `<?xml version="1.0"?><xar><toc><checksum style="sha1"><offset>0</offset></checksum>
            <file id="1"><name>dir</name><file id="2"><name>Payload~</name>
            <data><offset>20</offset><length>30</length><encoding style="application/x-gzip"/></data></file></file></toc></xar>`;
        expect(findPayload(toc)).toEqual({ offset: 20, length: 30, encoding: "application/x-gzip" });
        expect(() => findPayload("<xar><toc><file><name>Payload</name></file></toc></xar>")).toThrow("incomplete Payload entry");
    });

    it("parses XML entities and rejects malformed XML", () => {
        expect(parseXml("<a b='x &amp; y'>&lt;1&gt;</a>")).toMatchObject({ name: "a", attrs: { b: "x & y" }, text: "<1>" });
        expect(() => parseXml("<a><b></a>")).toThrow("malformed XML");
    });

    it("skips comments, processing instructions and declarations, and keeps CDATA as it is", () => {
        const xml = `<?xml version="1.0"?><!DOCTYPE x><!-- <a> --><a>1<!---->2<?pi <b> ?>3<![CDATA[<c>&amp;]]>&#65;&#x42;&foo;</a>`;
        expect(parseXml(xml)).toEqual({ name: "a", attrs: {}, children: [], text: "123<c>&amp;AB&foo;" });
    });

    it("reads attributes in either quotes, with spaces around =, and self-closing tags", () => {
        expect(parseXml(`<a x="1" y = '2 "q"' z\n=\t"&lt;"><b/><c k='v' /></a  >`)).toEqual({
            name: "a",
            attrs: { x: "1", y: "2 \"q\"", z: "<" },
            children: [
                { name: "b", attrs: {}, children: [], text: "" },
                { name: "c", attrs: { k: "v" }, children: [], text: "" },
            ],
            text: "",
        });
    });

    it("drops a \"<\" that starts no well-formed tag, keeping what follows as text", () => {
        // <b c> has an attribute without a value
        expect(parseXml("<a><b c>x</a>")).toMatchObject({ name: "a", children: [], text: "b c>x" });
        expect(parseXml("<a>1 < 2</a>")).toMatchObject({ name: "a", text: "1  2" });
        // An unclosed comment: a declaration up to the next ">", else dropped
        expect(() => parseXml("<a><!-- x</a>")).toThrow("malformed XML");
        expect(parseXml("<a>x</a><!-- y")).toMatchObject({ name: "a", text: "x" });
    });
});

describe("tgz member", () => {
    const member = "package/Runtime/universalwindows/arm64/UnityOpenXR.dll";

    it("reads the member and ignores the others", async () => {
        const archive = tgz({ "package/package.json": "{}", [member]: "dll" });
        expect((await readTgzMember(chunked(archive, 100), member)).toString()).toBe("dll");
    });

    it("follows pax long names", async () => {
        const long = `package/${"x".repeat(120)}/UnityOpenXR.dll`;
        expect((await readTgzMember(chunked(tgz({ [long]: "long" })), long)).toString()).toBe("long");
    });

    it("returns null without the member, and rejects a bad archive", async () => {
        expect(await readTgzMember(chunked(tgz({ "package/wrong.dll": "x" })), member)).toBeNull();
        await expect(readTgzMember(chunked(Buffer.from("invalid archive")), member)).rejects.toThrow();
    });
});

describe("tgz extraction", () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), "bs-arm64-tgz-")); });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    const out = () => path.join(dir, "out");

    it("unpacks every file of a release tarball, with its directories", async () => {
        const long = `bs-arm64-0.5.0-proton-11.0-3/licenses/${"x".repeat(120)}-LICENSE`;
        const big = Buffer.alloc(3 * 1024 * 1024 + 5, 0xab);
        const archive = gnuTgz([
            { name: "bs-arm64-0.5.0-proton-11.0-3/", type: "5" },
            { name: "bs-arm64-0.5.0-proton-11.0-3/runtime.json", data: "{}" },
            { name: "bs-arm64-0.5.0-proton-11.0-3/dxgi.dll", data: big },
            { name: "bs-arm64-0.5.0-proton-11.0-3/licenses/", type: "5" },
            { name: long, data: "license" },
            { name: "bs-arm64-0.5.0-proton-11.0-3/empty/", type: "5" },
        ]);
        expect(await extractTgz(chunked(archive, 65536), out())).toEqual([
            "bs-arm64-0.5.0-proton-11.0-3/runtime.json",
            "bs-arm64-0.5.0-proton-11.0-3/dxgi.dll",
            long,
        ]);
        expect(readFileSync(path.join(out(), "bs-arm64-0.5.0-proton-11.0-3/dxgi.dll")).equals(big)).toBe(true);
        expect(readFileSync(path.join(out(), long), "utf8")).toBe("license");
        expect(existsSync(path.join(out(), "bs-arm64-0.5.0-proton-11.0-3/empty"))).toBe(true);
    });

    it("unpacks pax long names and a ./ root", async () => {
        const long = `r/${"y".repeat(120)}.dll`;
        expect(await extractTgz(chunked(tgz({ [long]: "pax" })), out())).toEqual([long]);
        expect(await extractTgz(chunked(gnuTgz([{ name: "./", type: "5" }, { name: "./a/b.dll", data: "b" }])), path.join(dir, "out2"))).toEqual(["a/b.dll"]);
    });

    it.each([
        ["an absolute path", { name: "/etc/evil", data: "x" }],
        ["a parent dir", { name: "r/../../evil", data: "x" }],
        ["a parent dir in a directory member", { name: "../evil/", type: "5" as const }],
        ["a symlink", { name: "r/link", type: "2" as const, linkName: "/etc/passwd" }],
        ["a hard link", { name: "r/link", type: "1" as const, linkName: "r/a" }],
        ["a device", { name: "r/dev", type: "3" as const }],
        ["a fifo", { name: "r/fifo", type: "6" as const }],
        ["a backslash", { name: "r\\..\\evil", data: "x" }],
    ])("rejects %s and writes nothing outside", async (_what, member) => {
        await expect(extractTgz(chunked(gnuTgz([{ name: "r/a", data: "a" }, member])), out())).rejects.toThrow(/tar archive/);
        expect(existsSync(path.join(dir, "evil"))).toBe(false);
        expect(existsSync(path.join(out(), "r/link"))).toBe(false);
    });

    it("reads header numbers ended by spaces or NULs, and names with several trailing slashes", async () => {
        const tar = gunzipSync(gnuTgz([{ name: "r//", type: "5" }, { name: "r/a", data: "abc" }]));
        // The second header's size as old tars write it: space-padded, ended by a space
        const header = tar.subarray(512);
        header.write("         3 ", 124, "latin1");
        header.fill(0x20, 148, 156);
        const sum = header.subarray(0, 512).reduce((total, byte) => total + byte, 0);
        header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
        expect(await extractTgz(chunked(gzipSync(tar)), out())).toEqual(["r/a"]);
        expect(readFileSync(path.join(out(), "r/a"), "utf8")).toBe("abc");
    });

    it("rejects a file that is in the archive twice", async () => {
        await expect(extractTgz(chunked(gnuTgz([{ name: "r/a", data: "1" }, { name: "r/a", data: "2" }])), out()))
            .rejects.toThrow("duplicate member");
    });

    it("rejects a truncated or invalid archive", async () => {
        const archive = gnuTgz([{ name: "r/a", data: Buffer.alloc(100000, 1) }]);
        await expect(extractTgz(chunked(archive.subarray(0, archive.length - 50), 4096), out())).rejects.toThrow();
        await expect(extractTgz(chunked(Buffer.from("invalid archive")), path.join(dir, "out3"))).rejects.toThrow();
    });
});

describe("UnityOpenXR.dll patch", () => {
    it("rewrites the three UWP imports in place", () => {
        const original = openxrDll();
        const patched = patchUnityOpenXr(original);
        expect(patched.length).toBe(original.length);
        const text = patched.toString("latin1");
        for (const name of ["msvcp140.dll", "vcruntime140.dll", "kernel32.dll", "LoadLibraryW"]) {
            expect(text).toContain(`${name}\0`);
        }
        for (const name of ["MSVCP140_APP.dll", "VCRUNTIME140_APP.dll", "LoadPackagedLibrary", "api-ms-win-core"]) {
            expect(text).not.toContain(name);
        }
        // Only the strings changed
        const changed = [...original.keys()].filter(i => original[i] !== patched[i]);
        expect(Math.min(...changed)).toBeGreaterThanOrEqual(0x300);
        expect(original.toString("latin1")).toContain("MSVCP140_APP.dll");
    });

    it("refuses other machines, layouts and files", () => {
        expect(() => patchUnityOpenXr(openxrDll({ machine: 0x8664 }))).toThrow("expected an ARM64 image");
        expect(() => patchUnityOpenXr(openxrDll({ extraImport: true }))).toThrow("shares its import descriptor");
        expect(() => patchUnityOpenXr(patchUnityOpenXr(openxrDll()))).toThrow("unexpected import layout");
        expect(() => patchUnityOpenXr(Buffer.from("not a DLL"))).toThrow("not a valid PE file");
        const notPe = Buffer.alloc(256);
        notPe.writeUInt32LE(0x80, 0x3c);
        expect(() => patchUnityOpenXr(notPe)).toThrow("not a PE file");
    });
});
