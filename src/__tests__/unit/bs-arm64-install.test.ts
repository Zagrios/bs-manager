import { existsSync, readFileSync, readlinkSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BsArm64ErrorCode } from "main/services/bs-arm64/bs-arm64-error";
import { getBsArm64Status, installBsArm64Runtime, uninstallBsArm64Runtime } from "main/services/bs-arm64/bs-arm64-install";
import { OPENXR_RUNTIME_JSON } from "main/services/bs-arm64/bs-arm64-prefix";
import { BsArm64Instance } from "main/services/bs-arm64/bs-arm64-instance";
import { patchUnityOpenXr } from "main/services/bs-arm64/openxr-patch";
import { BsArm64Device, openxrDll, PROTON_TAG, read, write } from "../bs-arm64-fixture";

describe("native ARM64 runtime install / uninstall", () => {
    let device: BsArm64Device;
    beforeEach(() => { device = new BsArm64Device(); });
    afterEach(() => device.cleanup());

    const install = (mods = false) => installBsArm64Runtime(device.instance, device.installOptions({ mods }));
    const uninstall = () => uninstallBsArm64Runtime(device.instance, { compatDataPath: device.prefix, procRoot: device.proc });
    const state = (name: string) => readFileSync(device.inInstance(`.bs-arm64/${name}`), "utf8");
    const runtimeDir = () => path.join(device.prefix, "pfx/drive_c/bs-arm64");

    const expectUninstalled = () => {
        for (const [name, data] of Object.entries(device.originals)) {
            expect([name, read(device.inInstance(name)).toString()]).toEqual([name, data]);
        }
        expect(existsSync(device.inInstance("ucrtbs64.dll"))).toBe(false);
        expect(existsSync(device.inInstance("Beat Saber_Data/Plugins/ARM64"))).toBe(false);
        expect(existsSync(device.inInstance(".bs-arm64"))).toBe(false);
        expect(device.prefixUnchanged()).toBe(true);
    };

    const expectUnchanged = () => {
        expect(read(device.inInstance("Beat Saber.exe")).toString()).toBe(device.originals["Beat Saber.exe"]);
        expect(existsSync(device.inInstance(".bs-arm64"))).toBe(false);
    };

    it("installs every file, records the install, and sets up the prefix", async () => {
        await install();
        const player = "ARM64 unity ";
        expect(read(device.inInstance("Beat Saber.exe")).toString()).toBe(`${player}WindowsPlayer.exe`);
        expect(read(device.inInstance("UnityPlayer.dll")).toString()).toBe(`${player}UnityPlayer.dll`);
        expect(read(device.inInstance("MonoBleedingEdge/EmbedRuntime/MonoPosixHelper.dll")).toString()).toBe("new artifact MonoPosixHelper.dll");
        expect(read(device.inInstance("Beat Saber_Data/Plugins/ARM64/UnityOpenXR.dll"))).toEqual(patchUnityOpenXr(openxrDll()));
        expect(read(device.inInstance("openxr_loader.dll")).toString()).toBe("new artifact openxr_loader.dll");
        expect(read(device.inInstance(".bs-arm64/backup/Beat Saber.exe")).toString()).toBe(device.originals["Beat Saber.exe"]);
        expect(state("added").split("\n")).toEqual([
            "MonoBleedingEdge/EmbedRuntime/MonoPosixHelper.dll", "dxgi.dll", "d3d11.dll", "ucrtbs64.dll",
            "Beat Saber_Data/Plugins/ARM64/steam_api64.dll", "Beat Saber_Data/Plugins/ARM64/LIV_Bridge.dll",
            "Beat Saber_Data/Plugins/ARM64/UnityOpenXR.dll", "Beat Saber_Data/Plugins/ARM64/openxr_loader.dll",
            "openxr_loader.dll", "",
        ]);
        expect([state("installed"), state("mods"), state("proton-version")]).toEqual(["1.44.1\n", "0\n", `${PROTON_TAG}-arm64\n`]);

        expect(read(path.join(runtimeDir(), "aarch64-windows/lsteamclient_a64.dll")).toString()).toBe("new artifact lsteamclient_a64.dll");
        expect(readlinkSync(path.join(runtimeDir(), "aarch64-unix/wineopenxr_a64.so")))
            .toBe(path.join(device.proton, "files/lib/wine/aarch64-unix/wineopenxr.so"));
        expect(readFileSync(path.join(runtimeDir(), "wineopenxr_a64.json"), "utf8")).toBe(OPENXR_RUNTIME_JSON);
        expect(readFileSync(path.join(runtimeDir(), "proton-version"), "utf8")).toBe(`${PROTON_TAG}-arm64\n`);
        expect(device.commands.map(c => [path.basename(c.file), ...c.args])).toEqual([
            ["wine", "reg", "add", "HKLM\\Software\\Khronos\\OpenXR\\1", "/v", "ActiveRuntimeARM64", "/t", "REG_SZ", "/d", "C:\\bs-arm64\\wineopenxr_a64.json", "/f"],
            ["wineserver", "-w"],
        ]);
        expect(device.commands[0].env).toEqual({ WINEPREFIX: path.join(device.prefix, "pfx"), WINEDEBUG: "-all" });
        expect(device.logs[device.logs.length - 1]).toBe("done");
    });

    it("reinstalls and uninstalls back to the original files", async () => {
        await install();
        await install();
        for (const name of ["ucrtbs64.dll", "vcruntime140.dll", "msvcp140.dll"]) {
            expect(read(device.inInstance(name)).toString()).toBe(`new artifact ${name}`);
        }
        expect(state("added").split("\n").filter(l => l === "ucrtbs64.dll")).toHaveLength(1);
        expect(device.prefixUnchanged()).toBe(true);
        await uninstall();
        expectUninstalled();
    });

    it("reinstalls after an installed file was removed", async () => {
        await install();
        unlinkSync(device.inInstance("vcruntime140.dll"));
        await install();
        expect(read(device.inInstance("vcruntime140.dll")).toString()).toBe("new artifact vcruntime140.dll");
        await uninstall();
        expectUninstalled();
    });

    it("accepts every tested Proton build", async () => {
        for (const tag of [PROTON_TAG, "proton-11.0-3b"]) {
            device.setProton(tag);
            await install();
            expect(readFileSync(path.join(runtimeDir(), "proton-version"), "utf8")).toBe(`${tag}-arm64\n`);
        }
    });

    it("refuses an untested Proton before changing anything", async () => {
        write(path.join(device.proton, "version"), "0 GE-Proton11-7\n");
        await expect(install()).rejects.toMatchObject({ code: BsArm64ErrorCode.PROTON_UNTESTED, message: expect.stringContaining("Proton is GE-Proton11-7") });
        expectUnchanged();
        expect(device.prefixUnchanged()).toBe(true);
    });

    it("refuses another Unity engine before changing anything", async () => {
        write(device.inInstance("Beat Saber_Data/globalgamemanagers"), "\x002022.3.33f1\x00 1.40.8_7400");
        await expect(install()).rejects.toMatchObject({ code: BsArm64ErrorCode.UNSUPPORTED_ENGINE, message: expect.stringContaining("Unity 2022.3.33f1 (Beat Saber 1.40.8)") });
        expectUnchanged();
    });

    it("refuses an incomplete runtime or a non-ARM64 Proton before changing anything", async () => {
        unlinkSync(path.join(device.runtime, "ucrtbs64.dll"));
        await expect(install()).rejects.toMatchObject({ code: BsArm64ErrorCode.ARTIFACT_MISSING });
        expectUnchanged();
        write(path.join(device.runtime, "ucrtbs64.dll"), "x");
        unlinkSync(path.join(device.proton, "files/lib/wine/aarch64-unix/lsteamclient.so"));
        await expect(install()).rejects.toMatchObject({ code: BsArm64ErrorCode.PROTON_NOT_ARM64 });
        expectUnchanged();
        writeFileSync(path.join(device.runtime, "runtime.json"), "{}");
        await expect(install()).rejects.toMatchObject({ code: BsArm64ErrorCode.ARTIFACT_MISSING, message: expect.stringContaining("format") });
    });

    it("refuses a folder that is not Beat Saber", async () => {
        unlinkSync(device.inInstance("Beat Saber_Data/globalgamemanagers"));
        await expect(install()).rejects.toMatchObject({ code: BsArm64ErrorCode.NOT_AN_INSTANCE, message: expect.stringContaining("not a Beat Saber folder") });
    });

    it("creates a missing prefix with Proton", async () => {
        rmSync(device.prefix, { recursive: true });
        await install();
        expect(device.logs).toContain(`creating the Wine prefix in ${device.prefix}`);
        const create = device.commands[0];
        expect([create.file, ...create.args]).toEqual([path.join(device.proton, "proton"), "run", "wineboot"]);
        expect(create.env).toEqual({ STEAM_COMPAT_DATA_PATH: device.prefix, STEAM_COMPAT_CLIENT_INSTALL_PATH: device.steam });
        expect(existsSync(path.join(runtimeDir(), "proton-version"))).toBe(true);
    });

    it("fails before changing the instance when Proton cannot create the prefix", async () => {
        rmSync(device.prefix, { recursive: true });
        device.protonFails = true;
        await expect(install()).rejects.toMatchObject({ code: BsArm64ErrorCode.PREFIX_FAILED, message: expect.stringContaining("could not create the Wine prefix") });
        expectUnchanged();
    });

    it("fails when the registry value cannot be set, and puts the x64 files back", async () => {
        await expect(installBsArm64Runtime(device.instance, device.installOptions({ run: async () => false })))
            .rejects.toMatchObject({ code: BsArm64ErrorCode.PREFIX_FAILED });
        // The game files were already swapped when the prefix setup failed: none may stay
        for (const [name, data] of Object.entries(device.originals)) {
            expect([name, read(device.inInstance(name)).toString()]).toEqual([name, data]);
        }
        expect(existsSync(device.inInstance("ucrtbs64.dll"))).toBe(false);
        expect(existsSync(device.inInstance(".bs-arm64"))).toBe(false);
    });

    it("uninstalls an install that didn't finish", async () => {
        await install();
        rmSync(device.inInstance(".bs-arm64/installed"));
        await expect(uninstall()).resolves.toBeUndefined();
        expectUninstalled();
    });

    it("waits for programs in the prefix, and gives up when they keep running", async () => {
        device.addProcess(1234, "C:\\windows\\system32\\services.exe", ["HOME=/x", `WINEPREFIX=${device.prefix}/pfx/`]);
        await expect(installBsArm64Runtime(device.instance, device.installOptions({ idleTimeoutMs: 0 })))
            .rejects.toMatchObject({ code: BsArm64ErrorCode.PREFIX_BUSY, message: expect.stringContaining("services.exe") });
        expectUnchanged();
    });

    it("asks the given host for the programs in the prefix (the Flatpak's host)", async () => {
        const prefixPrograms = jest.fn(async () => new Map([[1234, "Beat Saber.exe"]]));
        const host = { isFile: async () => true, readText: async (): Promise<null> => null, prefixPrograms };
        await expect(installBsArm64Runtime(device.instance, device.installOptions({ idleTimeoutMs: 0, host })))
            .rejects.toMatchObject({ code: BsArm64ErrorCode.PREFIX_BUSY, message: expect.stringContaining("Beat Saber.exe") });
        expect(prefixPrograms).toHaveBeenCalledWith(path.join(device.prefix, "pfx"));
        expectUnchanged();
    });

    it("fails when a link to Proton's unix half doesn't resolve where Wine runs", async () => {
        unlinkSync(path.join(device.proton, "files/lib/wine/aarch64-unix/wineopenxr.so"));
        await expect(install()).rejects.toMatchObject({ code: BsArm64ErrorCode.PREFIX_FAILED, message: expect.stringContaining("wineopenxr.so is missing") });
        const host = { isFile: async () => false, readText: async (): Promise<null> => null, prefixPrograms: async () => new Map<number, string>() };
        write(path.join(device.proton, "files/lib/wine/aarch64-unix/wineopenxr.so"), "unix half");
        await expect(installBsArm64Runtime(device.instance, device.installOptions({ host })))
            .rejects.toMatchObject({ code: BsArm64ErrorCode.PREFIX_FAILED, message: expect.stringContaining("lsteamclient.so is missing") });
    });

    describe("BSIPA", () => {
        const upstream = "upstream MonoMod.Core 1.3.4";
        const withBsipa = (monomod: string) => {
            device.originals["winhttp.dll"] = "original BSIPA Doorstop";
            device.originals["Libs/MonoMod.Core.dll"] = monomod;
            write(device.inInstance("winhttp.dll"), device.originals["winhttp.dll"]);
            write(device.inInstance("Libs/MonoMod.Core.dll"), monomod);
            write(path.join(device.runtime, "winhttp.dll"), "ARM64 Doorstop");
            write(path.join(device.runtime, "MonoMod.Core.dll"), upstream);
        };

        it.each(["1.3.3+aa4a84749", "1.3.3-alpha.dev+aa4a84749"])("upgrades MonoMod.Core %s, reinstalls and restores", async version => {
            withBsipa(`MonoMod.Core ${version} build`);
            await install(true);
            expect(read(device.inInstance("winhttp.dll")).toString()).toBe("ARM64 Doorstop");
            expect(read(device.inInstance("Libs/MonoMod.Core.dll")).toString()).toBe(upstream);
            expect(state("mods")).toBe("1\n");
            await install(true);
            expect(device.warnings).toEqual([]);
            await install(false);
            expect(read(device.inInstance("Libs/MonoMod.Core.dll")).toString()).toBe(`MonoMod.Core ${version} build`);
            expect(read(device.inInstance("winhttp.dll")).toString()).toBe("original BSIPA Doorstop");
            await install(true);
            await uninstall();
            expectUninstalled();
        });

        it("leaves an unrecognized MonoMod.Core alone", async () => {
            withBsipa("user MonoMod.Core 1.3.6");
            await install(true);
            expect(device.warnings).toEqual(["Libs/MonoMod.Core.dll is not the recognized BSIPA MonoMod.Core 1.3.3; leaving it unchanged"]);
            expect(read(device.inInstance("Libs/MonoMod.Core.dll")).toString()).toBe("user MonoMod.Core 1.3.6");
            await uninstall();
            expectUninstalled();
        });

        it("does not restore BSIPA's files after BSIPA was uninstalled", async () => {
            withBsipa("1.3.3+aa4a84749");
            await install(true);
            unlinkSync(device.inInstance("winhttp.dll"));
            unlinkSync(device.inInstance("Libs/MonoMod.Core.dll"));
            await uninstall();
            expect(existsSync(device.inInstance("winhttp.dll"))).toBe(false);
            expect(existsSync(device.inInstance("Libs/MonoMod.Core.dll"))).toBe(false);
        });

        it("needs the runtime's Doorstop when BSIPA is installed", async () => {
            withBsipa("1.3.3+aa4a84749");
            unlinkSync(path.join(device.runtime, "winhttp.dll"));
            await expect(install(true)).rejects.toMatchObject({ code: BsArm64ErrorCode.ARTIFACT_MISSING });
        });
    });

    it("uninstalls an instance installed by bs-arm64 0.3 (with files later releases no longer install)", async () => {
        // What bs-arm64 0.3.x left: backups, its added list including vcruntime140_1.dll, no change since
        await install();
        write(device.inInstance("vcruntime140_1.dll"), "Microsoft ARM64 runtime");
        writeFileSync(device.inInstance(".bs-arm64/added"), `${state("added")}vcruntime140_1.dll\n`);
        unlinkSync(device.inInstance(".bs-arm64/mods")); // before "mods" existed: installed with mods
        await uninstall();
        expectUninstalled();
        expect(existsSync(device.inInstance("vcruntime140_1.dll"))).toBe(false);
    });

    it("keeps the original backups when reinstalling over another release", async () => {
        await install();
        write(device.inInstance("vcruntime140.dll"), "earlier release runtime");
        await install();
        expect(read(device.inInstance(".bs-arm64/backup/vcruntime140.dll")).toString()).toBe(device.originals["vcruntime140.dll"]);
        await uninstall();
        expectUninstalled();
    });

    it("refuses to uninstall what isn't installed", async () => {
        await expect(uninstall()).rejects.toMatchObject({ code: BsArm64ErrorCode.NOT_INSTALLED });
    });

    it("reports the status before and after install, and after a Proton update", async () => {
        const status = () => getBsArm64Status(device.instance, { runtimeDir: device.runtime, protonPath: device.proton, compatDataPath: device.prefix });
        expect(await status()).toEqual({
            version: "0.5.0", gameVersion: "1.44.1", engine: "6000.0.40f1", engineSupported: true, bsipa: false,
            installed: false, mods: false, installedProton: null, protonBuild: `${PROTON_TAG}-arm64`, protonArm64: true,
            protonTested: true, prefixExists: true, runtimeProton: null, ready: false,
        });
        await install();
        expect(await status()).toMatchObject({ installed: true, mods: false, installedProton: `${PROTON_TAG}-arm64`, runtimeProton: `${PROTON_TAG}-arm64`, ready: true });
        device.setProton("proton-11.0-3b");
        expect(await status()).toMatchObject({ ready: false, protonTested: true });
        device.setProton("proton-11.0-4");
        expect(await status()).toMatchObject({ protonTested: false });
        expect(await getBsArm64Status(device.instance, { protonPath: device.proton, compatDataPath: device.prefix }))
            .toMatchObject({ version: null, engineSupported: false, protonTested: false, installed: true });
    });

    it.each([
        ["\x006000.0.40f1\x00 1.44.1_20239", "1.44.1", "6000.0.40f1"],
        // the leftmost match: a version can't start inside a number, but an engine can
        ["x 1.2.3.4_5", "2.3.4", null],
        ["1234561.44.1_2 76000.0.40f1", "1234561.44.1", "6000.0.40f1"],
        [`${"9".repeat(10000)}.1.2_3`, `${"9".repeat(10000)}.1.2`, null],
    ])("reads the game version and engine from the data file %#", async (data, version, engine) => {
        write(device.inInstance("Beat Saber_Data/globalgamemanagers"), data);
        const instance = new BsArm64Instance(device.instance);
        expect(await instance.gameVersion()).toBe(version);
        expect(await instance.engineVersion()).toBe(engine);
    });

    it("reads the game version from BeatSaberVersion.txt when the data file has none", async () => {
        write(device.inInstance("Beat Saber_Data/globalgamemanagers"), "\x006000.0.40f1\x00");
        write(device.inInstance("BeatSaberVersion.txt"), "1.40.9_1234\n");
        await install();
        expect(state("installed")).toBe("1.40.9\n");
    });
});
