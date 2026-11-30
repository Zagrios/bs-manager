import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { prefixRuntimeProton, waitPrefixIdle } from "main/services/bs-arm64/bs-arm64-prefix";
import { runningPrefixPrograms } from "main/services/bs-arm64/host-access";
import { flatpakHostAccess, HOST_PREFIX_PROGRAMS_SCRIPT, parseHostPrefixPrograms } from "main/services/bs-arm64/command-runner";
import { BsArm64ErrorCode } from "main/services/bs-arm64/bs-arm64-error";
import { findSteamReaper, mostRecentSteamUser, steamFoveationEnabled } from "main/services/bs-arm64/bs-arm64-steam";
import { isArm64Proton, protonBuild, wineCommand } from "main/services/bs-arm64/proton-build";
import { isProtonTested, parseRuntimeManifest, readRuntimeManifest, verifyRuntimeChecksums } from "main/services/bs-arm64/runtime-manifest";
import { createHash } from "node:crypto";
import { BsArm64Device, testManifest, write } from "../bs-arm64-fixture";

jest.mock("electron-log", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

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

    it("waits on the given host's processes", async () => {
        const pfx = path.join(device.prefix, "pfx");
        const lists = [new Map([[10, "game.exe"]]), new Map<number, string>()];
        const prefixPrograms = jest.fn(async () => lists.shift());
        await waitPrefixIdle(pfx, { host: { prefixPrograms }, sleep: async () => {} });
        expect(prefixPrograms).toHaveBeenCalledTimes(2);
        expect(prefixPrograms).toHaveBeenCalledWith(pfx);
    });

    it("knows which Proton the prefix runtime was set up for", async () => {
        expect(await prefixRuntimeProton(device.prefix)).toBeNull();
        write(path.join(device.prefix, "pfx/drive_c/bs-arm64/proton-version"), "proton-11.0-3-arm64\n");
        expect(await prefixRuntimeProton(device.prefix)).toBe("proton-11.0-3-arm64");
    });
});

describe("the Flatpak's host", () => {
    const run = jest.fn();
    const host = flatpakHostAccess(run);
    afterEach(() => run.mockReset());

    it("checks and reads files with test and cat on the host", async () => {
        run.mockResolvedValueOnce({ code: 0, stdout: "" }).mockResolvedValueOnce({ code: 1, stdout: "" });
        expect(await host.isFile("/s/reaper")).toBe(true);
        expect(await host.isFile("/s/missing")).toBe(false);
        expect(run.mock.calls).toEqual([[["test", "-f", "/s/reaper"]], [["test", "-f", "/s/missing"]]]);
        run.mockResolvedValueOnce({ code: 0, stdout: "vdf" }).mockResolvedValueOnce({ code: 1, stdout: "" }).mockRejectedValueOnce(new Error("no flatpak-spawn"));
        expect(await host.readText("/s/a.vdf")).toBe("vdf");
        expect(await host.readText("/s/b.vdf")).toBeNull();
        expect(await host.readText("/s/c.vdf")).toBeNull();
        expect(run).toHaveBeenLastCalledWith(["cat", "--", "/s/c.vdf"]);
    });

    it("lists the prefix's programs with a script on the host", async () => {
        run.mockResolvedValue({ code: 0, stdout: "10\tC:\\windows\\system32\\services.exe\n11\t/p/bin/wineserver\n12\t\ngarbage\n" });
        expect(await host.prefixPrograms("/c/pfx")).toEqual(new Map([[10, "services.exe"], [11, "wineserver"], [12, ""]]));
        expect(run).toHaveBeenCalledWith(["bash", "-c", HOST_PREFIX_PROGRAMS_SCRIPT, "bash", "/c/pfx"]);
    });

    it("treats a failed listing as an error, not as an idle prefix", async () => {
        run.mockResolvedValueOnce({ code: 1, stdout: "" }).mockRejectedValueOnce(new Error("timed out"));
        await expect(host.prefixPrograms("/c/pfx")).rejects.toMatchObject({ code: BsArm64ErrorCode.PREFIX_FAILED });
        await expect(host.prefixPrograms("/c/pfx")).rejects.toMatchObject({ code: BsArm64ErrorCode.PREFIX_FAILED });
    });

    it("parses only complete lines", () => {
        expect(parseHostPrefixPrograms("")).toEqual(new Map());
        expect(parseHostPrefixPrograms("x\t1\n7\tgame.exe")).toEqual(new Map([[7, "game.exe"]]));
    });

    // The script itself, against this machine's /proc
    (process.platform === "linux" ? it : it.skip)("finds a process by its WINEPREFIX on Linux", async () => {
        const pfx = path.join(os.tmpdir(), "bs-arm64-script-test", "pfx");
        const child = spawn("sleep", ["30"], { env: { ...process.env, WINEPREFIX: `${pfx}/` }, stdio: "ignore" });
        try {
            const listed = await new Promise<string>((resolve, reject) => {
                const bash = spawn("bash", ["-c", HOST_PREFIX_PROGRAMS_SCRIPT, "bash", pfx], { stdio: ["ignore", "pipe", "inherit"] });
                let out = "";
                bash.stdout.on("data", chunk => { out += chunk; });
                bash.on("error", reject);
                bash.on("close", code => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}`))));
            });
            expect(parseHostPrefixPrograms(listed)).toEqual(new Map([[child.pid, "sleep"]]));
        } finally {
            child.kill();
        }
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
        [{ format: 1 }, "format 1 is not supported"],
        [{ protonVersions: [] }, "protonVersions"],
        [{ unity: { version: "x" } }, "unity.changeset"],
        [{ unity: { ...testManifest().unity, playerSha256: undefined } }, "unity.playerSha256"],
        [{ unity: { ...testManifest().unity, playerSha256: { "UnityPlayer.dll": "0".repeat(64) } } }, "unity.playerSha256"],
        [{ unity: { ...testManifest().unity, playerSha256: { ...testManifest().unity.playerSha256, "UnityPlayer.dll": "A".repeat(64) } } }, "unity.playerSha256"],
        [{ unity: { ...testManifest().unity, openxrSha256: undefined } }, "unity.openxrSha256"],
        [{ unity: { ...testManifest().unity, openxrSha256: "0".repeat(63) } }, "unity.openxrSha256"],
        [{ monomodCore: { version: "1", replaces: "(" } }, "monomodCore.replaces"],
    ])("rejects %j", (change, message) => {
        expect(() => parseRuntimeManifest({ ...testManifest(), ...change })).toThrow(message);
    });

    it("accepts pins for more player files than BSManager uses", () => {
        const unity = { ...testManifest().unity, playerSha256: { ...testManifest().unity.playerSha256, "Extra.dll": "0".repeat(64) } };
        expect(parseRuntimeManifest({ ...testManifest(), unity }).unity).toEqual(unity);
    });

    it("matches Proton builds to tested tags", () => {
        expect(isProtonTested("proton-11.0-3-arm64", ["proton-11.0-3"])).toBe(true);
        expect(isProtonTested("proton-11.0-3", ["proton-11.0-3"])).toBe(true);
        expect(isProtonTested("proton-11.0-3-beta-arm64", ["proton-11.0-3"])).toBe(false);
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
