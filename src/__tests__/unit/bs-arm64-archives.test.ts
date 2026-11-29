import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { patchUnityOpenXr } from "main/services/bs-arm64/openxr-patch";
import { readTgzMember } from "main/services/bs-arm64/tgz";
import { extractUnityPkg, findPayload, parseXml } from "main/services/bs-arm64/unity-pkg";
import { cpio, openxrDll, tgz, unityPkg, xarPkg } from "../bs-arm64-fixture";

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
