import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync, deflateSync } from "node:zlib";
import type { BsArm64InstallOptions } from "main/services/bs-arm64/bs-arm64-install";
import type { ProtonCommand } from "main/services/bs-arm64/proton-build";
import type { RuntimeManifest } from "main/services/bs-arm64/runtime-manifest";

/**
 * Test helpers for the native ARM64 runtime, after bs-arm64's tests/fixture.py: a fake device in a
 * temp dir (HOME with Steam, an ARM64 Proton, a Wine prefix, a runtime release, a filled download
 * cache and a Beat Saber instance), and tiny Unity packages.
 */

export const UNITY_VERSION = "6000.0.40f1";
export const OPENXR_VERSION = "1.14.3";
export const PROTON_TAG = "proton-11.0-3";
export const STEAM_USER = "76561198000000001"; // account id 39734273

export const RUNTIME_DLLS = [
    "lsteamclient_a64.dll", "wineopenxr_a64.dll", "steam_api64.dll", "openxr_loader.dll",
    "dxgi.dll", "d3d11.dll", "MonoPosixHelper.dll", "LIV_Bridge.dll",
    "ucrtbs64.dll", "vcruntime140.dll", "msvcp140.dll",
];

/** The fake Unity player's PLAYER_FILES (in Variations/win_arm64_player_nondevelopment_mono/) */
export const UNITY_PLAYER: Record<string, string> = Object.fromEntries(
    ["WindowsPlayer.exe", "UnityPlayer.dll", "UnityCrashHandler64.exe", "MonoBleedingEdge/EmbedRuntime/mono-2.0-bdwgc.dll"]
        .map(name => [name, `ARM64 unity ${name}`]));

export function sha256(data: string | Buffer): string {
    return createHash("sha256").update(data).digest("hex");
}

export function testManifest(overrides: Partial<RuntimeManifest> = {}): RuntimeManifest {
    return {
        format: 2,
        version: "0.5.0",
        protonTag: PROTON_TAG,
        protonVersions: [PROTON_TAG, "proton-11.0-3b"],
        unity: {
            version: UNITY_VERSION, changeset: "157d81624ddf", openxrVersion: OPENXR_VERSION,
            playerSha256: Object.fromEntries(Object.entries(UNITY_PLAYER).map(([name, data]) => [name, sha256(data)])),
            openxrSha256: sha256(openxrDll()),
        },
        monomodCore: { version: "1.3.4", replaces: "1\\.3\\.3(-alpha\\.dev)?\\+aa4a84749" },
        bsVersions: ["1.40.9", "1.44.1"],
        bsipaVersions: ["4.3.7"],
        dlls: [...RUNTIME_DLLS, "winhttp.dll", "MonoMod.Core.dll"],
        ...overrides,
    };
}

export function write(file: string, data: string | Buffer): void {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, data);
}

export function read(file: string): Buffer {
    return readFileSync(file);
}

export class BsArm64Device {
    public readonly root = mkdtempSync(path.join(os.tmpdir(), "bs-arm64-test-"));
    public readonly home = path.join(this.root, "home");
    public readonly steam = path.join(this.home, ".steam/steam");
    public readonly instance = path.join(this.root, "instance");
    public readonly runtime = path.join(this.root, "runtime");
    public readonly cache = path.join(this.root, "cache");
    public readonly prefix = path.join(this.root, "compatdata");
    public readonly proton = path.join(this.root, "proton");
    public readonly proc = path.join(this.root, "proc");
    /** Commands the fake CommandRunner was given */
    public readonly commands: ProtonCommand[] = [];
    /** `proton run wineboot` fails to create the prefix */
    public protonFails = false;
    public readonly logs: string[] = [];
    public readonly warnings: string[] = [];

    public readonly originals: Record<string, string> = {
        "Beat Saber.exe": "original x64 player",
        "UnityPlayer.dll": "original x64 engine",
        "UnityCrashHandler64.exe": "original crash handler",
        "MonoBleedingEdge/EmbedRuntime/mono-2.0-bdwgc.dll": "original mono",
        "vcruntime140.dll": "original x64 runtime",
        "msvcp140.dll": "original x64 C++ library",
    };

    public constructor() {
        for (const [name, data] of Object.entries(this.originals)) {
            write(this.inInstance(name), data);
        }
        write(this.inInstance("Beat Saber_Data/globalgamemanagers"), `\0${UNITY_VERSION}\0 1.44.1_20239`);
        write(path.join(this.prefix, "pfx/drive_c/windows/system32/ucrtbase.dll"), "prefix UCRT unchanged");
        write(path.join(this.prefix, "pfx/user.reg"), "prefix runtime settings unchanged");
        mkdirSync(this.proc, { recursive: true });

        this.setProton(PROTON_TAG);
        for (const name of ["lsteamclient.so", "wineopenxr.so"]) {
            write(path.join(this.proton, "files/lib/wine/aarch64-unix", name), "unix half");
        }
        write(path.join(this.proton, "proton"), "#!/bin/sh\n");
        write(path.join(this.steam, "steamrtarm64/reaper"), "#!/bin/sh\n");
        write(path.join(this.steam, "config/loginusers.vdf"), `"users"\n{\n\t"${STEAM_USER}"\n\t{\n\t\t"MostRecent"\t\t"1"\n\t}\n}\n`);

        const unity = path.join(this.cache, `unity-${UNITY_VERSION}`, "Variations/win_arm64_player_nondevelopment_mono");
        for (const [name, data] of Object.entries(UNITY_PLAYER)) {
            write(path.join(unity, name), data);
        }
        write(path.join(this.cache, `unity-openxr-${OPENXR_VERSION}/UnityOpenXR.uwp.dll`), openxrDll());
        for (const name of RUNTIME_DLLS) {
            write(path.join(this.runtime, name), `new artifact ${name}`);
        }
        write(path.join(this.runtime, "runtime.json"), JSON.stringify(testManifest(), null, 2));
    }

    public cleanup(): void {
        rmSync(this.root, { recursive: true, force: true });
    }

    public inInstance(rel: string): string {
        return path.join(this.instance, rel);
    }

    public setProton(tag: string, suffix = "-arm64"): void {
        write(path.join(this.proton, "version"), `0 ${tag}${suffix}\n`);
    }

    public setFoveation(on: boolean): void {
        const account = (BigInt(STEAM_USER) - BigInt("76561197960265728")).toString();
        const apps = on ? "\t\t\t\t\t\"620980\"\n\t\t\t\t\t{\n\t\t\t\t\t\t\"FDMEnable\"\t\t\"1\"\n\t\t\t\t\t}\n" : "";
        write(path.join(this.steam, `userdata/${account}/config/localconfig.vdf`),
            `"UserLocalConfigStore"\n{\n\t"Software"\n\t{\n\t\t"Valve"\n\t\t{\n\t\t\t"Steam"\n\t\t\t{\n\t\t\t\t"apps"\n\t\t\t\t{\n${apps}\t\t\t\t}\n\t\t\t}\n\t\t}\n\t}\n}\n`);
    }

    /** A process in the fake /proc */
    public addProcess(pid: number, argv0: string, environ: string[]): void {
        write(path.join(this.proc, String(pid), "environ"), `${environ.join("\0")}\0`);
        write(path.join(this.proc, String(pid), "cmdline"), `${argv0}\0`);
    }

    /** Records commands; `proton run wineboot` creates the prefix like Proton does. */
    public readonly run = async (command: ProtonCommand): Promise<boolean> => {
        this.commands.push(command);
        if (command.args[0] === "run" && command.args[1] === "wineboot" && !this.protonFails) {
            mkdirSync(path.join(command.env.STEAM_COMPAT_DATA_PATH, "pfx/drive_c"), { recursive: true });
        }
        return true;
    };

    public readonly download = async (url: string): Promise<void> => {
        throw new Error(`unexpected download of ${url}`);
    };

    public installOptions(overrides: Partial<BsArm64InstallOptions> = {}): BsArm64InstallOptions {
        return {
            runtimeDir: this.runtime,
            protonPath: this.proton,
            compatDataPath: this.prefix,
            steamRoot: this.steam,
            procRoot: this.proc,
            cacheDir: this.cache,
            mods: false,
            download: this.download,
            run: this.run,
            log: message => this.logs.push(message),
            warn: message => this.warnings.push(message),
            ...overrides,
        };
    }

    /** True while the prefix's shared runtime and registry files are as created */
    public prefixUnchanged(): boolean {
        return read(path.join(this.prefix, "pfx/drive_c/windows/system32/ucrtbase.dll")).toString() === "prefix UCRT unchanged"
            && read(path.join(this.prefix, "pfx/user.reg")).toString() === "prefix runtime settings unchanged";
    }
}

// --- archives ----------------------------------------------------------------------------------

/** odc cpio archive of regular files. */
export function cpio(members: Record<string, Buffer | string>): Buffer {
    const parts: Buffer[] = [];
    for (const [name, content] of [...Object.entries(members), ["TRAILER!!!", ""] as const]) {
        const encoded = Buffer.from(`${name}\0`);
        const data = Buffer.from(content);
        const mode = name === "TRAILER!!!" ? 0 : 0o100644;
        // magic, dev, ino, mode, uid, gid, nlink, rdev, mtime, namesize, filesize
        const header = `070707${"000000".repeat(2)}${mode.toString(8).padStart(6, "0")}${"000000".repeat(4)}${"0".repeat(11)}`
            + `${encoded.length.toString(8).padStart(6, "0")}${data.length.toString(8).padStart(11, "0")}`;
        parts.push(Buffer.from(header, "latin1"), encoded, data);
    }
    return Buffer.concat(parts);
}

/** xar archive with one raw-stored "Payload" entry, like Unity's .pkg. */
export function xarPkg(payload: Buffer, options: { encoding?: string; name?: string } = {}): Buffer {
    const heapPrefix = Buffer.from("other entry data");
    const toc = Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>\n<xar><toc><file id="1"><name>Distribution</name></file>`
        + `<file id="2"><name>${options.name ?? "Payload"}</name><data><offset>${heapPrefix.length}</offset>`
        + `<length>${payload.length}</length><encoding style='${options.encoding ?? "application/octet-stream"}'/></data></file>`
        + "</toc></xar>");
    const tocZ = deflateSync(toc);
    const header = Buffer.alloc(28);
    header.write("xar!", 0, "latin1");
    header.writeUInt16BE(28, 4);
    header.writeUInt16BE(1, 6);
    header.writeBigUInt64BE(BigInt(tocZ.length), 8);
    header.writeBigUInt64BE(BigInt(toc.length), 16);
    header.writeUInt32BE(1, 24);
    return Buffer.concat([header, tocZ, heapPrefix, payload]);
}

export function unityPkg(members: Record<string, Buffer | string>): Buffer {
    return xarPkg(gzipSync(cpio(members)));
}

function tarHeader(name: string, size: number, type: string, linkName = ""): Buffer {
    const header = Buffer.alloc(512);
    header.write(name.slice(0, 100), 0, "utf8");
    header.write(linkName.slice(0, 100), 157, "utf8");
    header.write("0000644\0", 100, "latin1");
    header.write("0000000\0", 108, "latin1");
    header.write("0000000\0", 116, "latin1");
    header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "latin1");
    header.write("00000000000\0", 136, "latin1");
    header.write(type, 156, "latin1");
    header.write("ustar\0", 257, "latin1");
    header.write("00", 263, "latin1");
    header.fill(0x20, 148, 156);
    let sum = 0;
    for (const byte of header) { sum += byte; }
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
    return header;
}

function padded(data: Buffer): Buffer {
    return Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

/** A .tgz with the members, in order; long names get a pax header. */
export function tgz(members: Record<string, Buffer | string>): Buffer {
    const parts: Buffer[] = [];
    for (const [name, content] of Object.entries(members)) {
        const data = Buffer.from(content);
        if (Buffer.byteLength(name) > 100) {
            const record = ` path=${name}\n`;
            let { length } = record;
            length += String(length + String(length).length).length;
            const pax = Buffer.from(`${length}${record}`);
            parts.push(tarHeader("PaxHeader", pax.length, "x"), padded(pax));
        }
        parts.push(tarHeader(name, data.length, "0"), padded(data));
    }
    parts.push(Buffer.alloc(1024));
    return gzipSync(Buffer.concat(parts));
}

export type TarMember = { name: string; type?: "0" | "1" | "2" | "3" | "5" | "6"; data?: Buffer | string; linkName?: string };

/**
 * A .tgz as GNU tar writes one (`tar -czf`, as build.sh packages a runtime release): directory
 * members, GNU long names ("././@LongLink"), and other member types for the negative tests.
 */
export function gnuTgz(members: TarMember[]): Buffer {
    const parts: Buffer[] = [];
    for (const { name, type = "0", data = "", linkName } of members) {
        const content = Buffer.from(data);
        if (Buffer.byteLength(name) > 100) {
            const longName = Buffer.from(`${name}\0`);
            parts.push(tarHeader("././@LongLink", longName.length, "L"), padded(longName));
        }
        parts.push(tarHeader(name, content.length, type, linkName), padded(content));
    }
    parts.push(Buffer.alloc(1024));
    return gzipSync(Buffer.concat(parts));
}

/**
 * Minimal ARM64 PE with the UWP imports the OpenXR patch rewrites (bs-arm64's test_fetch.openxr_dll);
 * testManifest pins the default one.
 */
export function openxrDll(options: { machine?: number; extraImport?: boolean } = {}): Buffer {
    const data = Buffer.alloc(2048);
    const pe = 0x80;
    const opt = 0x98;
    const raw = 0x200;
    data.writeUInt32LE(pe, 0x3c);
    data.write("PE\0\0", pe, "latin1");
    data.writeUInt16LE(options.machine ?? 0xaa64, pe + 4);
    data.writeUInt16LE(1, pe + 6);
    data.writeUInt16LE(240, pe + 20);
    data.writeUInt16LE(0x20b, opt);
    data.writeUInt32LE(0x1000, opt + 120);
    data.writeUInt32LE(80, opt + 124);
    const section = opt + 240 + 8;
    data.writeUInt32LE(data.length - raw, section);
    data.writeUInt32LE(0x1000, section + 4);
    data.writeUInt32LE(data.length - raw, section + 8);
    data.writeUInt32LE(raw, section + 12);
    const names = ["MSVCP140_APP.dll", "VCRUNTIME140_APP.dll", "api-ms-win-core-libraryloader-l2-1-0.dll"];
    names.forEach((name, i) => {
        const nameOff = 0x300 + i * 64;
        const thunkOff = 0x400 + i * 16;
        const descriptor = raw + i * 20;
        data.writeUInt32LE(thunkOff - raw + 0x1000, descriptor);
        data.writeUInt32LE(nameOff - raw + 0x1000, descriptor + 12);
        data.write(name, nameOff, "latin1");
        if (i === 2) {
            data.writeBigUInt64LE(BigInt(0x1300), thunkOff);
            data.write("LoadPackagedLibrary", 0x502, "latin1");
            if (options.extraImport) {
                data.writeBigUInt64LE(BigInt(0x1340), thunkOff + 8);
                data.write("GetCurrentPackageId", 0x542, "latin1");
            }
        }
    });
    return data;
}
