import path from "node:path";
import { BsArm64Error, BsArm64ErrorCode } from "./bs-arm64-error";
import { openBsArm64Instance } from "./bs-arm64-install";
import { prefixRuntimeDir, prefixRuntimeProton } from "./bs-arm64-prefix";
import { findSteamReaper, steamFoveationEnabled } from "./bs-arm64-steam";
import { HostFiles } from "./host-access";
import { protonBuild } from "./proton-build";

/**
 * What starting a natively installed instance needs: the command line Steam would use, plus the
 * environment the ARM64 build needs. Port of bs-arm64's launch.py, without running anything:
 * BSManager's launcher runs the plan.
 */

export const BS_ARM64_APP_ID = "620980";
export const BS_ARM64_EXECUTABLE = "Beat Saber.exe";

export type NativeLaunchEnvInput = {
    instancePath: string;
    compatDataPath: string;
    steamRoot: string;
    /** Load BSIPA's Doorstop (mods) */
    mods: boolean;
    /** Valve's foveated rendering (fdm_injection) */
    foveation: boolean;
    /** Wine, DXVK, OpenXR and Steam API logging */
    debug?: boolean;
    /** The environment the game inherits (default process.env): DISPLAY, XDG_RUNTIME_DIR and FDM_DEBUG are kept if set */
    baseEnv?: NodeJS.ProcessEnv;
    /** For the default XDG_RUNTIME_DIR (default process.getuid()) */
    uid?: number;
};

/** The variables a native launch sets; everything else is inherited. */
export function buildNativeLaunchEnv(input: NativeLaunchEnvInput): Record<string, string> {
    const baseEnv = input.baseEnv ?? process.env;
    const uid = input.uid ?? process.getuid?.() ?? 1000;
    const env: Record<string, string> = {
        // Started outside a graphical session (e.g. over SSH): use the device's main X display.
        DISPLAY: baseEnv.DISPLAY || ":0",
        XDG_RUNTIME_DIR: baseEnv.XDG_RUNTIME_DIR || `/run/user/${uid}`,
        SteamAppId: BS_ARM64_APP_ID,
        SteamGameId: BS_ARM64_APP_ID,
        SteamOverlayGameId: BS_ARM64_APP_ID,
        STEAM_COMPAT_APP_ID: BS_ARM64_APP_ID,
        SteamEnv: "1", // run in Steam's environment (BSManager #585: unicode song titles)
        STEAM_COMPAT_DATA_PATH: input.compatDataPath,
        STEAM_COMPAT_INSTALL_PATH: input.instancePath,
        STEAM_COMPAT_CLIENT_INSTALL_PATH: input.steamRoot,
        // Our Wine builtins (lsteamclient_a64, wineopenxr_a64)
        WINEDLLPATH: prefixRuntimeDir(input.compatDataPath),
        // Mod loader: BSIPA's Doorstop (winhttp.dll) in the game dir, else Wine's builtin.
        // Without mods, always the builtin, so Doorstop never loads.
        WINEDLLOVERRIDES: input.mods ? "winhttp=n,b" : "winhttp=b",
    };
    // Valve's Renderpass Optimizer, which Steam turns on for Beat Saber on the Steam Frame
    // (rpo_debug=enable in the game's Steam Frame settings). RPO_DEBUG in the environment wins.
    env.RPO_DEBUG = baseEnv.RPO_DEBUG || "enable";
    env.VK_INSTANCE_LAYERS = "VK_LAYER_VALVE_rpo";
    // Valve's foveated rendering (fdm_injection), enabled as Steam does for "Foveated Rendering".
    // Steam uses plain "enable", the layer's default strength, which is very noticeable in Beat
    // Saber on the Frame; the low preset is much less so. FDM_DEBUG in the environment (enable,med,
    // enable,hi, or plain enable) picks another one.
    if (input.foveation) {
        env.FDM_DEBUG = baseEnv.FDM_DEBUG || "enable,lo";
        env.VK_INSTANCE_LAYERS = "VK_LAYER_VALVE_rpo:VK_LAYER_VALVE_fdm_injection";
    }
    if (input.debug) {
        Object.assign(env, {
            STEAMAPI_ARM64_LOG: "1",
            XR_LOADER_DEBUG: "all",
            DXVK_LOG_LEVEL: "info",
            WINEDEBUG: "+loaddll,err,warn+openxr,warn+module,+debugstr",
        });
    }
    return env;
}

/** Steam's reaper prefix (`reaper SteamLaunch AppId=620980 --`), empty without a reaper. */
export function reaperWrapper(reaper: string | null): string[] {
    return reaper ? [reaper, "SteamLaunch", `AppId=${BS_ARM64_APP_ID}`, "--"] : [];
}

/** Proton running the game. */
export function protonGameCommand(protonPath: string, instancePath: string, gameArgs: readonly string[] = []): string[] {
    return [path.join(protonPath, "proton"), "run", path.join(instancePath, BS_ARM64_EXECUTABLE), ...gameArgs];
}

export type NativeLaunchRequest = {
    instancePath: string;
    protonPath: string;
    compatDataPath: string;
    steamRoot: string;
    /** Start with mods; ignored (no mods) if the instance was installed without them */
    mods: boolean;
    /** Foveated rendering on/off; undefined or null: follow Beat Saber's Foveated Rendering switch in Steam */
    foveation?: boolean | null;
    debug?: boolean;
    /** Arguments for the game (e.g. fpfc) */
    gameArgs?: string[];
    baseEnv?: NodeJS.ProcessEnv;
    uid?: number;
    /** Reads Steam's files where Steam runs (in the Flatpak: on the host); default this machine */
    steamFiles?: HostFiles;
};

export type NativeLaunchPlan = {
    /** Steam's reaper and its arguments; empty when Steam has no reaper */
    wrapper: string[];
    /** `<proton> run <instance>/Beat Saber.exe <gameArgs>`: what a user's %command% stands for */
    command: string[];
    /** wrapper + command: the full command line */
    argv: string[];
    /** Variables to set on top of the inherited environment */
    env: Record<string, string>;
    /** Working directory: the instance */
    cwd: string;
    /** Whether mods load (requested and installed with mods) */
    mods: boolean;
    foveation: boolean;
};

/**
 * Checks that the instance can start natively and returns how. Reads the instance's install
 * record, the prefix runtime's Proton build and Steam's files; runs nothing.
 * Throws NOT_INSTALLED, or PROTON_CHANGED when install must run again for the selected Proton.
 */
export async function planNativeLaunch(request: NativeLaunchRequest): Promise<NativeLaunchPlan> {
    const instance = await openBsArm64Instance(request.instancePath);
    if (!(await instance.isInstalled())) {
        throw new BsArm64Error(BsArm64ErrorCode.NOT_INSTALLED, `${instance.path} has no native ARM64 runtime install; install it first`);
    }
    // The prefix runtime links to the unix halves of the Proton it was installed with.
    const builtFor = await prefixRuntimeProton(request.compatDataPath);
    const proton = await protonBuild(request.protonPath);
    if (builtFor !== proton) {
        throw new BsArm64Error(BsArm64ErrorCode.PROTON_CHANGED, `Proton changed (${builtFor || "unknown"} -> ${proton}); install again`);
    }
    // Installed without mods: BSIPA's winhttp.dll (if any) is still the x64 one.
    const mods = request.mods && await instance.modsEnabled();
    const foveation = request.foveation ?? await steamFoveationEnabled(request.steamRoot, BS_ARM64_APP_ID, request.steamFiles);
    const wrapper = reaperWrapper(await findSteamReaper(request.steamRoot, request.steamFiles));
    const command = protonGameCommand(request.protonPath, instance.path, request.gameArgs ?? []);
    return {
        wrapper,
        command,
        argv: [...wrapper, ...command],
        env: buildNativeLaunchEnv({
            instancePath: instance.path,
            compatDataPath: request.compatDataPath,
            steamRoot: request.steamRoot,
            mods,
            foveation,
            debug: request.debug,
            baseEnv: request.baseEnv,
            uid: request.uid,
        }),
        cwd: instance.path,
        mods,
        foveation,
    };
}
