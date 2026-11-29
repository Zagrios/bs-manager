import { copyFile, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { BsArm64Error, BsArm64ErrorCode } from "./bs-arm64-error";
import { CommandRunner, createPrefixCommand, protonBuild, protonUnixLibDir, wineCommand } from "./proton-build";

/**
 * The Wine prefix (BSManager's shared compatdata): our runtime dir, the registry value, and the
 * Windows programs running in it. Port of bs-arm64's prefix.py and proton.create_prefix.
 *
 * The registry value is set with the prefix's own `wine reg add`, as bs-arm64 did, not by editing
 * system.reg: wineserver keeps the registry in memory and writes it back when it exits, so a direct
 * edit is lost (or clobbers other changes) whenever any wineserver for the prefix runs, and the file
 * format (key timestamps, escaping, the #arch header) is Wine's to change. `wineserver -w` afterwards
 * waits until the value is saved.
 */

/** Inside the prefix: C:\bs-arm64, the WINEDLLPATH for our Wine builtins */
export const PREFIX_RUNTIME_DIR = "drive_c/bs-arm64";

export const OPENXR_REGISTRY_KEY = "HKLM\\Software\\Khronos\\OpenXR\\1";
export const OPENXR_REGISTRY_VALUE = "ActiveRuntimeARM64";
export const OPENXR_RUNTIME_JSON_WINDOWS_PATH = "C:\\bs-arm64\\wineopenxr_a64.json";

/** Lets openxr_loader.dll find wineopenxr_a64 (see setupPrefixRuntime) */
export const OPENXR_RUNTIME_JSON = `{
   "file_format_version": "1.0.0",
   "runtime": {
      "library_path": "C:\\\\bs-arm64\\\\aarch64-windows\\\\wineopenxr_a64.dll"
   }
}
`;

/** The Wine builtins whose Windows half we ship and whose unix half is Proton's */
const PREFIX_BUILTINS = ["lsteamclient_a64", "wineopenxr_a64"] as const;

/** WINEPREFIX of a compatdata dir (STEAM_COMPAT_DATA_PATH) */
export function prefixPfx(compatDataPath: string): string {
    return path.join(compatDataPath, "pfx");
}

/** <pfx>/drive_c/bs-arm64: the WINEDLLPATH a native launch needs */
export function prefixRuntimeDir(compatDataPath: string): string {
    return path.join(prefixPfx(compatDataPath), PREFIX_RUNTIME_DIR);
}

export async function prefixExists(compatDataPath: string): Promise<boolean> {
    return stat(path.join(prefixPfx(compatDataPath), "drive_c")).then(s => s.isDirectory(), () => false);
}

/**
 * Proton build the prefix runtime dir was set up for: it links to that Proton's unix libraries.
 * When it differs from the selected Proton's build, install must run again before a launch.
 */
export async function prefixRuntimeProton(compatDataPath: string): Promise<string | null> {
    return readFile(path.join(prefixRuntimeDir(compatDataPath), "proton-version"), "utf8")
        .then(text => text.trim(), (): null => null);
}

/** PID -> program name of the processes in this prefix (Proton sets WINEPREFIX to "<pfx>/"). */
export async function runningPrefixPrograms(pfx: string, procRoot = "/proc"): Promise<Map<number, string>> {
    const wanted = new Set([`WINEPREFIX=${pfx}`, `WINEPREFIX=${pfx}/`]);
    const programs = new Map<number, string>();
    const entries = await readdir(procRoot).catch((): string[] => []);
    for (const name of entries) {
        if (!/^[0-9]+$/.test(name)) { continue; }
        try {
            const environ = (await readFile(path.join(procRoot, name, "environ"))).toString("utf8").split("\0");
            if (environ.some(entry => wanted.has(entry))) {
                // "C:\windows\system32\services.exe" -> "services.exe"
                const argv0 = (await readFile(path.join(procRoot, name, "cmdline"))).toString("utf8").split("\0")[0];
                programs.set(parseInt(name, 10), argv0.replace(/\\/g, "/").split("/").pop());
            }
        } catch {
            // gone, or not ours to read
        }
    }
    return programs;
}

export type WaitIdleOptions = {
    timeoutMs?: number;
    procRoot?: string;
    log?: (message: string) => void;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
};

/**
 * Wait for the programs in the prefix to exit: the game, a process left hanging by an earlier
 * launch, or Wine's helpers that linger for a few seconds after BSManager ran IPA.exe. Installing
 * would otherwise replace files in use, and `wineserver -w` would wait forever.
 */
export async function waitPrefixIdle(pfx: string, options: WaitIdleOptions = {}): Promise<void> {
    const { timeoutMs = 30_000, procRoot = "/proc", log } = options;
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); }));
    const now = options.now ?? Date.now;
    const end = now() + timeoutMs;
    let programs = await runningPrefixPrograms(pfx, procRoot);
    if (programs.size) { log?.("waiting for Windows programs in the Wine prefix to exit"); }
    while (programs.size && now() < end) {
        await sleep(1000);
        programs = await runningPrefixPrograms(pfx, procRoot);
    }
    if (programs.size) {
        const names = [...new Set(programs.values())].sort().join(", ") || "unknown";
        throw new BsArm64Error(BsArm64ErrorCode.PREFIX_BUSY,
            `still running in ${pfx}: ${names}; close it (if nothing is open, restart the device) and try again`);
    }
}

/**
 * Let Proton set up compatdata/pfx as it does on a game's first start. This is the prefix a
 * launch from BSManager would have made.
 */
export async function createPrefix(compatDataPath: string, protonPath: string, steamRoot: string, run: CommandRunner): Promise<void> {
    await mkdir(compatDataPath, { recursive: true });
    await run(createPrefixCommand(protonPath, compatDataPath, steamRoot)).catch(() => false); // checked below
    if (!(await prefixExists(compatDataPath))) {
        throw new BsArm64Error(BsArm64ErrorCode.PREFIX_FAILED, `Proton could not create the Wine prefix in ${compatDataPath}`);
    }
}

/** C:\bs-arm64 with our Wine builtins, and the registry value that selects our OpenXR runtime. */
export async function setupPrefixRuntime(
    compatDataPath: string,
    protonPath: string,
    runtimeDir: string,
    run: CommandRunner,
    log?: (message: string) => void,
): Promise<void> {
    const runtime = prefixRuntimeDir(compatDataPath);
    log?.(`prefix runtime in ${runtime}`);
    const windowsDir = path.join(runtime, "aarch64-windows");
    const unixDir = path.join(runtime, "aarch64-unix");
    await mkdir(windowsDir, { recursive: true });
    await mkdir(unixDir, { recursive: true });
    for (const name of PREFIX_BUILTINS) {
        await copyFile(path.join(runtimeDir, `${name}.dll`), path.join(windowsDir, `${name}.dll`));
        // The Windows halves are built from this Proton's source; reuse its unix halves.
        const link = path.join(unixDir, `${name}.so`);
        await rm(link, { force: true });
        await symlink(path.join(protonUnixLibDir(protonPath), `${name.replace(/_a64$/, "")}.so`), link);
    }
    await writeFile(path.join(runtime, "wineopenxr_a64.json"), OPENXR_RUNTIME_JSON);
    await writeFile(path.join(runtime, "proton-version"), `${await protonBuild(protonPath)}\n`);

    // Our openxr_loader.dll prefers ActiveRuntimeARM64 over Proton's ActiveRuntime
    // (which points at the ARM64EC wineopenxr a pure ARM64 process cannot load).
    log?.(`registry: ${OPENXR_REGISTRY_KEY} ${OPENXR_REGISTRY_VALUE}`);
    const pfx = prefixPfx(compatDataPath);
    const regAdd = wineCommand(protonPath, "wine", pfx, [
        "reg", "add", OPENXR_REGISTRY_KEY, "/v", OPENXR_REGISTRY_VALUE, "/t", "REG_SZ", "/d", OPENXR_RUNTIME_JSON_WINDOWS_PATH, "/f",
    ], 180_000);
    if (!(await run(regAdd).catch(() => false))) {
        throw new BsArm64Error(BsArm64ErrorCode.PREFIX_FAILED, "setting the OpenXR runtime in the Wine prefix failed or timed out");
    }
    if (!(await run(wineCommand(protonPath, "wineserver", pfx, ["-w"], 60_000)).catch(() => false))) {
        throw new BsArm64Error(BsArm64ErrorCode.PREFIX_FAILED, `Wine in ${pfx} did not shut down; restart the device and try again`);
    }
}
