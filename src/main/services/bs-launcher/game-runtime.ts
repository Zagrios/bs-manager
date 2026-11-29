import path from "path";
import { BS_APP_ID } from "main/constants";
import { LaunchMod, LaunchMods } from "shared/models/bs-launch/launch-option.interface";
import type { NativeLaunchPlan } from "../bs-arm64";

export type ProtonConfig = {
    protonPath: string;
    compatDataPath: string;
    steamPath: string;
    nixOS: boolean;
    // ARM64 Proton (Steam Frame)
    arm64?: boolean;
};

export interface GameRuntime {
    readonly supportsElevation: boolean;
    runCommand(exePath: string): string;
    prefixCommand(exePath: string): string;
    gameEnv(launchMods: LaunchMod[], gameFolder: string): Record<string, string>;
    prefixEnv(): Record<string, string>;
}

export const windowsNativeRuntime: GameRuntime = {
    supportsElevation: true,
    runCommand: exePath => `"${exePath}"`,
    prefixCommand: exePath => `"${exePath}"`,
    gameEnv: () => ({}),
    prefixEnv: () => ({}),
};

// What the user picked in BSManager's launch mods
function launchModsEnv(launchMods: LaunchMod[], gameFolder: string): Record<string, string> {
    return {
        ...(launchMods.includes(LaunchMods.PROTON_LOGS) ? {
            PROTON_LOG: "1",
            PROTON_LOG_DIR: path.join(gameFolder, "Logs"),
        } : {}),
        ...(launchMods.includes(LaunchMods.PARALLEL_VIEWS) ? { OXR_PARALLEL_VIEWS: "1" } : {}),
    };
}

// Valve's eye-tracked foveated rendering for the x64 build on the Steam Frame, as Steam sets it up.
// Native ARM64 instances get it from their launch plan (planNativeLaunch's foveation) instead.
const FOVEATED_RENDERING_ENV = {
    FDM_DEBUG: "enable",
    VK_INSTANCE_LAYERS: "VK_LAYER_VALVE_rpo:VK_LAYER_VALVE_fdm_injection",
};

export function protonRuntime(config: ProtonConfig): GameRuntime {
    const proton = config.nixOS
        ? `steam-run "${config.protonPath}"`
        : `"${config.protonPath}"`;
    const prefixEnv = () => ({
        STEAM_COMPAT_DATA_PATH: config.compatDataPath,
        STEAM_COMPAT_CLIENT_INSTALL_PATH: config.steamPath,
    });

    return {
        supportsElevation: false,
        runCommand: exePath => `${proton} run "${exePath}"`,
        prefixCommand: exePath => `${proton} runinprefix "${exePath}"`,
        prefixEnv,
        gameEnv: (launchMods, gameFolder) => ({
            ...prefixEnv(),
            "WINEDLLOVERRIDES": "winhttp=n,b", // Required for mods to work
            "STEAM_COMPAT_INSTALL_PATH": gameFolder,
            "STEAM_COMPAT_APP_ID": BS_APP_ID,
            // Run game in steam environment; fixes #585 for unicode song titles
            "SteamEnv": "1",
            // Fix reflections in Monado
            "OXR_NO_TEXTURE_SOURCE_ALPHA": "1",
            ...launchModsEnv(launchMods, gameFolder),
            // The layers only exist on the Frame: elsewhere they'd stop the game from starting
            ...(config.arm64 && launchMods.includes(LaunchMods.FOVEATED_RENDERING) ? FOVEATED_RENDERING_ENV : {}),
        }),
    };
}

// Arguments bash passes on as they are
const PLAIN_SHELL_WORD = /^[\w@%+=:,./-]+$/;

/** One argument for the bash command line the launch runs; quoted like BSManager's other paths. */
export function shellQuote(arg: string): string {
    return PLAIN_SHELL_WORD.test(arg) ? arg : `"${arg.replace(/["\\$`]/g, "\\$&")}"`;
}

/**
 * A native ARM64 instance (externals/bs-arm64): started as its launch plan (planNativeLaunch) says,
 * Steam's reaper running `proton run "<instance>/Beat Saber.exe"`, with the environment the ARM64
 * build needs (Proton and Steam variables, the prefix runtime, foveated rendering) and what the
 * user picked in BSManager's launch mods. A user's %command% wraps all of it. It runs in the
 * foreground, so the game is tracked as usual.
 */
export function bsArm64Runtime(config: ProtonConfig, plan: NativeLaunchPlan): GameRuntime {
    return {
        ...protonRuntime(config),
        runCommand: () => [...plan.wrapper, ...plan.command].map(shellQuote).join(" "),
        gameEnv: (launchMods, gameFolder) => ({ ...plan.env, ...launchModsEnv(launchMods, gameFolder) }),
    };
}

export type GameRuntimeFacts = {
    platform: NodeJS.Platform;
    getProtonConfig?: () => Promise<ProtonConfig>;
};

export async function resolveGameRuntime(
    { platform, getProtonConfig }: GameRuntimeFacts,
    bsArm64Launch?: NativeLaunchPlan
): Promise<GameRuntime> {
    if (platform !== "linux") {
        return windowsNativeRuntime;
    }
    if (!getProtonConfig) {
        throw new Error("A Proton configuration is required to run Beat Saber on Linux");
    }
    const config = await getProtonConfig();
    return bsArm64Launch ? bsArm64Runtime(config, bsArm64Launch) : protonRuntime(config);
}
