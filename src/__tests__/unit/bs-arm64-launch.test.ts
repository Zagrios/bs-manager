import { rmSync, unlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { BsArm64ErrorCode } from "main/services/bs-arm64/bs-arm64-error";
import { installBsArm64Runtime } from "main/services/bs-arm64/bs-arm64-install";
import { buildNativeLaunchEnv, NativeLaunchRequest, planNativeLaunch } from "main/services/bs-arm64/bs-arm64-launch";
import { BsArm64Device, write } from "../bs-arm64-fixture";

const APP_ID = "620980";

describe("native ARM64 launch plan", () => {
    let device: BsArm64Device;
    beforeEach(async () => {
        device = new BsArm64Device();
        await installBsArm64Runtime(device.instance, device.installOptions({ mods: true }));
    });
    afterEach(() => device.cleanup());

    const plan = (overrides: Partial<NativeLaunchRequest> = {}) => planNativeLaunch({
        instancePath: device.instance,
        protonPath: device.proton,
        compatDataPath: device.prefix,
        steamRoot: device.steam,
        mods: true,
        baseEnv: { HOME: device.home },
        uid: 1000,
        ...overrides,
    });

    it("runs Proton under Steam's reaper with the game arguments, in the instance", async () => {
        const result = await plan({ gameArgs: ["--no-yeet", "fpfc"] });
        const game = path.join(device.instance, "Beat Saber.exe");
        const proton = [path.join(device.proton, "proton"), "run", game, "--no-yeet", "fpfc"];
        expect(result.wrapper).toEqual([path.join(device.steam, "steamrtarm64/reaper"), "SteamLaunch", `AppId=${APP_ID}`, "--"]);
        expect(result.command).toEqual(proton);
        expect(result.argv).toEqual([...result.wrapper, ...proton]);
        expect(result.cwd).toBe(device.instance);
    });

    it("falls back to the 32-bit reaper, then to Proton directly", async () => {
        unlinkSync(path.join(device.steam, "steamrtarm64/reaper"));
        write(path.join(device.steam, "ubuntu12_32/reaper"), "");
        expect((await plan()).wrapper[0]).toBe(path.join(device.steam, "ubuntu12_32/reaper"));
        unlinkSync(path.join(device.steam, "ubuntu12_32/reaper"));
        const direct = await plan();
        expect(direct.wrapper).toEqual([]);
        expect(direct.argv[1]).toBe("run");
    });

    it("sets the environment", async () => {
        const { env } = await plan();
        expect(env).toEqual({
            DISPLAY: ":0",
            XDG_RUNTIME_DIR: "/run/user/1000",
            SteamAppId: APP_ID,
            SteamGameId: APP_ID,
            SteamOverlayGameId: APP_ID,
            STEAM_COMPAT_APP_ID: APP_ID,
            SteamEnv: "1",
            STEAM_COMPAT_DATA_PATH: device.prefix,
            STEAM_COMPAT_INSTALL_PATH: device.instance,
            STEAM_COMPAT_CLIENT_INSTALL_PATH: device.steam,
            WINEDLLPATH: path.join(device.prefix, "pfx/drive_c/bs-arm64"),
            WINEDLLOVERRIDES: "winhttp=n,b",
            RPO_DEBUG: "enable",
            VK_INSTANCE_LAYERS: "VK_LAYER_VALVE_rpo",
        });
    });

    it("keeps DISPLAY and XDG_RUNTIME_DIR, and adds the debug variables", () => {
        const env = buildNativeLaunchEnv({
            instancePath: "/i", compatDataPath: "/c", steamRoot: "/s", mods: false, foveation: false, debug: true,
            baseEnv: { DISPLAY: ":1", XDG_RUNTIME_DIR: "/run/user/42" },
        });
        expect(env).toMatchObject({
            DISPLAY: ":1", XDG_RUNTIME_DIR: "/run/user/42", WINEDLLOVERRIDES: "winhttp=b",
            STEAMAPI_ARM64_LOG: "1", XR_LOADER_DEBUG: "all", DXVK_LOG_LEVEL: "info",
            WINEDEBUG: "+loaddll,err,warn+openxr,warn+module,+debugstr",
        });
    });

    it("loads Wine's builtin winhttp without mods", async () => {
        expect((await plan({ mods: false })).env.WINEDLLOVERRIDES).toBe("winhttp=b");
    });

    it("never loads Doorstop in an instance installed without mods", async () => {
        await installBsArm64Runtime(device.instance, device.installOptions({ mods: false }));
        const result = await plan({ mods: true });
        expect(result.mods).toBe(false);
        expect(result.env.WINEDLLOVERRIDES).toBe("winhttp=b");
    });

    it("turns on Valve's Renderpass Optimizer, as Steam does for Beat Saber", async () => {
        expect((await plan()).env).toMatchObject({ RPO_DEBUG: "enable", VK_INSTANCE_LAYERS: "VK_LAYER_VALVE_rpo" });
        expect((await plan({ baseEnv: { RPO_DEBUG: "enable,disable_d24" } })).env.RPO_DEBUG).toBe("enable,disable_d24");
    });

    it("follows Steam's Foveated Rendering switch", async () => {
        expect((await plan()).env.FDM_DEBUG).toBeUndefined();
        device.setFoveation(true);
        const on = await plan();
        expect(on.foveation).toBe(true);
        expect(on.env).toMatchObject({ FDM_DEBUG: "enable,lo", VK_INSTANCE_LAYERS: "VK_LAYER_VALVE_rpo:VK_LAYER_VALVE_fdm_injection" });
        device.setFoveation(false);
        expect((await plan()).env.VK_INSTANCE_LAYERS).toBe("VK_LAYER_VALVE_rpo");
    });

    it("lets the request override the switch, and keeps an FDM_DEBUG preset", async () => {
        device.setFoveation(true);
        expect((await plan({ foveation: false })).env.FDM_DEBUG).toBeUndefined();
        device.setFoveation(false);
        expect((await plan({ foveation: true })).env.FDM_DEBUG).toBe("enable,lo");
        expect((await plan({ foveation: true, baseEnv: { FDM_DEBUG: "enable,hi" } })).env.FDM_DEBUG).toBe("enable,hi");
    });

    it("reads Steam's files through steamFiles (the Flatpak's host)", async () => {
        const reaper = path.join(device.steam, "steamrtarm64/reaper");
        const loginusers = await readFile(path.join(device.steam, "config/loginusers.vdf"), "utf8");
        device.setFoveation(true);
        const localconfig = path.join(device.steam, "userdata/39734273/config/localconfig.vdf");
        const hostFiles: Record<string, string> = {
            [reaper]: "",
            [path.join(device.steam, "config/loginusers.vdf")]: loginusers,
            [localconfig]: await readFile(localconfig, "utf8"),
        };
        // The sandbox sees none of them
        rmSync(device.steam, { recursive: true });
        expect((await plan()).wrapper).toEqual([]);
        const steamFiles = {
            isFile: async (file: string) => file in hostFiles,
            readText: async (file: string) => hostFiles[file] ?? null,
        };
        const result = await plan({ steamFiles });
        expect(result.wrapper[0]).toBe(reaper);
        expect(result.foveation).toBe(true);
    });

    it("refuses when Proton changed since install", async () => {
        device.setProton("proton-11.0-3b");
        await expect(plan()).rejects.toMatchObject({ code: BsArm64ErrorCode.PROTON_CHANGED, message: expect.stringContaining("Proton changed") });
    });

    it("refuses an instance without the runtime", async () => {
        rmSync(device.inInstance(".bs-arm64"), { recursive: true });
        await expect(plan()).rejects.toMatchObject({ code: BsArm64ErrorCode.NOT_INSTALLED });
    });
});
