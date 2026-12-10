import { BSVersion } from "shared/bs-version.interface";

export const LaunchMods = {
    OCULUS: "oculus",
    FPFC: "fpfc",
    DEBUG: "debug",
    SKIP_STEAM: "skip_steam",
    EDITOR: "editor",
    PROTON_LOGS: "proton_logs",
    PARALLEL_VIEWS: "parallel_views",
    // Turns off Adaptive SFX and Screen Distortion on the Steam Frame (ARM64 Linux) before each launch
    FRAME_PERFORMANCE_SETTINGS: "frame_performance_settings",
} as const;

export type LaunchMod = typeof LaunchMods[keyof typeof LaunchMods];

export interface LaunchOption {
    version: BSVersion,
    launchMods?: LaunchMod[],
    command?: string,
    admin?: boolean
}
