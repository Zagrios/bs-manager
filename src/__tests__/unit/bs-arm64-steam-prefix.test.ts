import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { prefixRuntimeProton, runningPrefixPrograms, waitPrefixIdle } from "main/services/bs-arm64/bs-arm64-prefix";
import { findSteamReaper, mostRecentSteamUser, steamFoveationEnabled } from "main/services/bs-arm64/bs-arm64-steam";
import { isArm64Proton, protonBuild, wineCommand } from "main/services/bs-arm64/proton-build";
import { isProtonTested, parseRuntimeManifest, readRuntimeManifest, verifyRuntimeChecksums } from "main/services/bs-arm64/runtime-manifest";
import { createHash } from "node:crypto";
import { BsArm64Device, testManifest, write } from "../bs-arm64-fixture";

describe("Steam client files", () => {
    let root: string;
    beforeEach(() => { root = mkdtempSync(path.join(os.tmpdir(), "bs-arm64-steam-")); });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    const users = (body: string) => write(path.join(root, "config/loginusers.vdf"), `"users"\n{\n${body}}\n`);
    const user = (id: string, fields: Record<string, string>) =>
        `\t"${id}"\n\t{\n${Object.entries(fields).map(([k, v]) => `\t\t"${k}"\t\t"${v}"\n`).join("")}\t}\n`;

    it("prefers the MostRecent user", async () => {
        users(user("76561197960265729", { Timestamp: "9" }) + user("76561197960265730", { MostRecent: "1", Timestamp: "1" }));
        expect(await mostRecentSteamUser(root)).toBe("2");
    });

    it("else the newest timestamp", async () => {
        users(user("76561197960265729", { Timestamp: "9" }) + user("76561197960265730", { Timestamp: "1" }));
        expect(await mostRecentSteamUser(root)).toBe("1");
    });

    it("reads the Foveated Rendering switch, ignoring key case", async () => {
        users(user("76561197960265729", { mostrecent: "1" }));
        expect(await steamFoveationEnabled(root, "620980")).toBe(false);
        write(path.join(root, "userdata/1/config/localconfig.vdf"),
            "\"UserLocalConfigStore\"\n{\n\t\"software\"\n\t{\n\t\t\"valve\"\n\t\t{\n\t\t\t\"Steam\"\n\t\t\t{\n\t\t\t\t\"Apps\"\n\t\t\t\t{\n"
            + "\t\t\t\t\t\"620980\"\n\t\t\t\t\t{\n\t\t\t\t\t\t\"fdmenable\"\t\t\"1\"\n\t\t\t\t\t}\n\t\t\t\t}\n\t\t\t}\n\t\t}\n\t}\n}\n");
        expect(await steamFoveationEnabled(root, "620980")).toBe(true);
    });

    it("finds nothing in an empty or broken Steam folder", async () => {
        expect(await steamFoveationEnabled(root, "620980")).toBe(false);
        expect(await findSteamReaper(root)).toBeNull();
        write(path.join(root, "config/loginusers.vdf"), "\"users\" {");
        expect(await mostRecentSteamUser(root)).toBeNull();
    });
});

describe("Proton and prefix", () => {
    let device: BsArm64Device;
    beforeEach(() => { device = new BsArm64Device(); });
    afterEach(() => device.cleanup());

    it("reads Proton's build", async () => {
        expect(await protonBuild(device.proton)).toBe("proton-11.0-3-arm64");
        expect(await isArm64Proton(device.proton)).toBe(true);
        expect(await protonBuild(path.join(device.root, "nothing"))).toBe("unknown");
        write(path.join(device.proton, "version"), "1234\n");
        expect(await protonBuild(device.proton)).toBe("unknown");
    });

    it("runs wine with Proton's bin dir on PATH", () => {
        expect(wineCommand("/p", "wineserver", "/c/pfx", ["-w"], 60_000)).toEqual({
            file: "/p/files/bin-arm64/wineserver", args: ["-w"], env: { WINEPREFIX: "/c/pfx", WINEDEBUG: "-all" },
            pathPrepend: "/p/files/bin-arm64", timeoutMs: 60_000,
        });
    });

    it("finds the programs running in the prefix", async () => {
        const pfx = path.join(device.prefix, "pfx");
        device.addProcess(10, "C:\\windows\\system32\\services.exe", [`WINEPREFIX=${pfx}/`]);
        device.addProcess(11, "/usr/bin/wineserver", [`WINEPREFIX=${pfx}`]);
        device.addProcess(12, "other", ["WINEPREFIX=/elsewhere/pfx"]);
        write(path.join(device.proc, "self/environ"), "x");
        expect(await runningPrefixPrograms(pfx, device.proc)).toEqual(new Map([[10, "services.exe"], [11, "wineserver"]]));
    });

    it("waits until the prefix is idle", async () => {
        const pfx = path.join(device.prefix, "pfx");
        device.addProcess(10, "game.exe", [`WINEPREFIX=${pfx}/`]);
        let sleeps = 0;
        await waitPrefixIdle(pfx, {
            procRoot: device.proc,
            sleep: async () => { sleeps++; rmSync(path.join(device.proc, "10"), { recursive: true }); },
        });
        expect(sleeps).toBe(1);
    });

    it("knows which Proton the prefix runtime was set up for", async () => {
        expect(await prefixRuntimeProton(device.prefix)).toBeNull();
        write(path.join(device.prefix, "pfx/drive_c/bs-arm64/proton-version"), "proton-11.0-3-arm64\n");
        expect(await prefixRuntimeProton(device.prefix)).toBe("proton-11.0-3-arm64");
    });
});

describe("runtime.json", () => {
    let device: BsArm64Device;
    beforeEach(() => { device = new BsArm64Device(); });
    afterEach(() => device.cleanup());

    it("reads the manifest build.sh writes", async () => {
        expect(await readRuntimeManifest(device.runtime)).toEqual(testManifest());
    });

    it.each([
        [{ format: 2 }, "format 2 is not supported"],
        [{ protonVersions: [] }, "protonVersions"],
        [{ unity: { version: "x" } }, "unity.changeset"],
        [{ monomodCore: { version: "1", replaces: "(" } }, "monomodCore.replaces"],
    ])("rejects %j", (change, message) => {
        expect(() => parseRuntimeManifest({ ...testManifest(), ...change })).toThrow(message);
    });

    it("matches Proton builds to tested tags", () => {
        expect(isProtonTested("proton-11.0-3-arm64", ["proton-11.0-3"])).toBe(true);
        expect(isProtonTested("proton-11.0-3", ["proton-11.0-3"])).toBe(true);
        expect(isProtonTested("proton-11.0-3b-arm64", ["proton-11.0-3"])).toBe(false);
        expect(isProtonTested("GE-Proton11-7", ["proton-11.0-3"])).toBe(false);
    });

    it("verifies SHA256SUMS", async () => {
        const sum = (rel: string) => createHash("sha256").update(`new artifact ${rel}`).digest("hex");
        writeFileSync(path.join(device.runtime, "SHA256SUMS"),
            `${sum("dxgi.dll")}  dxgi.dll\n${sum("d3d11.dll")}  d3d11.dll\n${sum("x")}  missing.dll\n${sum("x")}  ../escape\n`);
        write(path.join(device.runtime, "d3d11.dll"), "changed");
        expect(await verifyRuntimeChecksums(device.runtime)).toEqual(["d3d11.dll", "missing.dll", "../escape"]);
    });
});
