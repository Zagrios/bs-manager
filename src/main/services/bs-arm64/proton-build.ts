import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { BsArm64Error, BsArm64ErrorCode } from "./bs-arm64-error";

/**
 * A Proton install as the native ARM64 runtime sees it: its build, its unix-side libraries,
 * and the commands that run its wine. Port of bs-arm64's proton.py (running the commands is
 * left to a CommandRunner, see command-runner.ts).
 */

/** A program to run with extra environment variables (on top of BSManager's own). */
export type ProtonCommand = {
    file: string;
    args: string[];
    env: Record<string, string>;
    /** Directory to put first on PATH */
    pathPrepend?: string;
    timeoutMs: number;
};

/** Runs a command quietly; true if it exited with 0, false if it failed or ran out of time. */
export type CommandRunner = (command: ProtonCommand) => Promise<boolean>;

/** E.g. "proton-11.0-3-arm64", from Proton's "version" file ("<timestamp> <build>"). */
export async function protonBuild(protonPath: string): Promise<string> {
    const text = await readFile(path.join(protonPath, "version"), "utf8").catch(() => "");
    return text.split(/\s+/).filter(Boolean)[1] ?? "unknown";
}

export function protonUnixLibDir(protonPath: string): string {
    return path.join(protonPath, "files/lib/wine/aarch64-unix");
}

export async function isArm64Proton(protonPath: string): Promise<boolean> {
    return stat(path.join(protonUnixLibDir(protonPath), "lsteamclient.so")).then(s => s.isFile(), () => false);
}

export async function requireArm64Proton(protonPath: string): Promise<void> {
    if (!(await isArm64Proton(protonPath))) {
        throw new BsArm64Error(BsArm64ErrorCode.PROTON_NOT_ARM64, `${protonPath} is not an ARM64 Proton`);
    }
}

/** "wine" or "wineserver" of this Proton, in a prefix, quietly. */
export function wineCommand(protonPath: string, program: "wine" | "wineserver", pfx: string, args: string[], timeoutMs: number): ProtonCommand {
    const binDir = path.join(protonPath, "files/bin-arm64");
    return {
        file: path.join(binDir, program),
        args,
        env: { WINEPREFIX: pfx, WINEDEBUG: "-all" },
        // Proton's wine finds its wineserver through PATH
        pathPrepend: binDir,
        timeoutMs,
    };
}

/**
 * `proton run wineboot`: Proton creates or updates the prefix before it starts the program, as on
 * a game's first start; wineboot itself returns at once.
 */
export function createPrefixCommand(protonPath: string, compatDataPath: string, steamRoot: string): ProtonCommand {
    return {
        file: path.join(protonPath, "proton"),
        args: ["run", "wineboot"],
        env: { STEAM_COMPAT_DATA_PATH: compatDataPath, STEAM_COMPAT_CLIENT_INSTALL_PATH: steamRoot },
        timeoutMs: 300_000,
    };
}
