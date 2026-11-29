import path from "node:path";
import { readFile, rename, writeFile } from "node:fs/promises";

/**
 * The two Beat Saber settings that cost the most performance on the Steam Frame: Adaptive SFX
 * (its loudness measurement takes most of the audio thread on ARM64) and Screen Distortion (a lot
 * of GPU time). The game keeps them in its settings in the Wine prefix, shared by every version
 * that uses the prefix:
 *   PlayerData.dat (JSON)  localPlayers[].playerSpecificSettings.adaptiveSfx  (game default: true)
 *   settings.ini (key=value lines)  quality.screen_displacement_fx  (game default: true)
 */

/** The game's settings folder, relative to a Proton compatdata folder (STEAM_COMPAT_DATA_PATH). */
export const BEAT_SABER_SETTINGS_DIR = path.join("pfx", "drive_c", "users", "steamuser", "AppData", "LocalLow", "Hyperbolic Magnetism", "Beat Saber");

const SCREEN_DISTORTION_KEY = "quality.screen_displacement_fx";

/** Which of the two files existed and got the value (the game writes them on its first start). */
export type FramePerformanceSettingsResult = { playerData: boolean; settings: boolean };

async function readIfExists(file: string): Promise<string | undefined> {
    return readFile(file, "utf8").catch((error: NodeJS.ErrnoException): undefined => {
        if (error?.code === "ENOENT") { return undefined; }
        throw error;
    });
}

/** Writes next to the file and renames it over, so the game never reads a half-written file. */
async function replaceFile(file: string, content: string): Promise<void> {
    const temp = `${file}.bsm-${process.pid}.tmp`;
    await writeFile(temp, content, "utf8");
    await rename(temp, file);
}

/** Sets adaptiveSfx for every local player; the rest of PlayerData.dat is kept. */
export function withAdaptiveSfx(playerData: string, enabled: boolean): string {
    const data = JSON.parse(playerData);
    for (const player of Array.isArray(data?.localPlayers) ? data.localPlayers : []) {
        if (player?.playerSpecificSettings && typeof player.playerSpecificSettings === "object") {
            player.playerSpecificSettings.adaptiveSfx = enabled;
        }
    }
    // The game writes it compact, on one line
    return JSON.stringify(data);
}

/** Sets quality.screen_displacement_fx in settings.ini, keeping every other line and the line endings. */
export function withScreenDistortion(settings: string, enabled: boolean): string {
    const newline = settings.includes("\r\n") ? "\r\n" : "\n";
    const line = `${SCREEN_DISTORTION_KEY}=${enabled}`;
    const pattern = /^quality\.screen_displacement_fx=.*$/m;
    if (pattern.test(settings)) {
        return settings.replace(pattern, line);
    }
    const separator = settings === "" || settings.endsWith("\n") ? "" : newline;
    return `${settings}${separator}${line}${newline}`;
}

/**
 * Sets Adaptive SFX and Screen Distortion in the game's settings in a Proton prefix: both off when
 * `reduced`, else both back to the game's defaults (on). A file that doesn't exist yet is left
 * alone; the game creates it with its defaults on its first start.
 */
export async function setFramePerformanceSettings(compatDataPath: string, reduced: boolean): Promise<FramePerformanceSettingsResult> {
    const dir = path.join(compatDataPath, BEAT_SABER_SETTINGS_DIR);
    const result: FramePerformanceSettingsResult = { playerData: false, settings: false };

    const playerDataFile = path.join(dir, "PlayerData.dat");
    const playerData = await readIfExists(playerDataFile);
    if (playerData !== undefined) {
        await replaceFile(playerDataFile, withAdaptiveSfx(playerData, !reduced));
        result.playerData = true;
    }

    const settingsFile = path.join(dir, "settings.ini");
    const settings = await readIfExists(settingsFile);
    if (settings !== undefined) {
        await replaceFile(settingsFile, withScreenDistortion(settings, !reduced));
        result.settings = true;
    }

    return result;
}
