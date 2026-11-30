import { copyFile, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { forEachSequential } from "shared/helpers/promise.helpers";
import { compareCodeUnits } from "shared/helpers/string.helpers";
import { BsArm64Error, BsArm64ErrorCode } from "./bs-arm64-error";
import { HostAccess, localHostAccess } from "./host-access";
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

export const OPENXR_REGISTRY_KEY = String.raw`HKLM\Software\Khronos\OpenXR\1`;
export const OPENXR_REGISTRY_VALUE = "ActiveRuntimeARM64";
export const OPENXR_RUNTIME_JSON_WINDOWS_PATH = String.raw`C:\bs-arm64\wineopenxr_a64.json`;

/** Lets openxr_loader.dll find wineopenxr_a64 (see setupPrefixRuntime) */
export const OPENXR_RUNTIME_JSON = String.raw`{
   "file_format_version": "1.0.0",
   "runtime": {
      "library_path": "C:\\bs-arm64\\aarch64-windows\\wineopenxr_a64.dll"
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

export function prefixExists(compatDataPath: string): Promise<boolean> {
    return stat(path.join(prefixPfx(compatDataPath), "drive_c")).then(s => s.isDirectory(), () => false);
}

/**
 * Proton build the prefix runtime dir was set up for: it links to that Proton's unix libraries.
 * When it differs from the selected Proton's build, install must run again before a launch.
 */
export function prefixRuntimeProton(compatDataPath: string): Promise<string | null> {
    return readFile(path.join(prefixRuntimeDir(compatDataPath), "proton-version"), "utf8")
        .then(text => text.trim(), (): null => null);
}

export type WaitIdleOptions = {
    timeoutMs?: number;
    /** Where the prefix's programs run (default this machine, with procRoot as /proc) */
    host?: Pick<HostAccess, "prefixPrograms">;
    procRoot?: string;
    log?: (message: string) => void;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
};

/**
 * Wait for the programs in the prefix to exit: the game, a process left hanging by an earlier
 * launch, or Wine's helpers that linger for a few seconds after BSManager ran IPA.exe. Installing
 * would otherwise replace files in use, and `wineserver -w` would wait forever.
 * In the Flatpak, host is the host's process list: Wine runs there, outside the sandbox's /proc.
 */
export async function waitPrefixIdle(pfx: string, options: WaitIdleOptions = {}): Promise<void> {
    const { timeoutMs = 30_000, log } = options;
    const host = options.host ?? localHostAccess(options.procRoot);
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); }));
    const now = options.now ?? Date.now;
    const end = now() + timeoutMs;
    /** Checks again every second until nothing runs or the time is up; what still runs. */
    const poll = async (programs: Map<number, string>): Promise<Map<number, string>> => {
        if (!programs.size || now() >= end) { return programs; }
        await sleep(1000);
        return poll(await host.prefixPrograms(pfx));
    };
    const first = await host.prefixPrograms(pfx);
    if (first.size) { log?.("waiting for Windows programs in the Wine prefix to exit"); }
    const programs = await poll(first);
    if (programs.size) {
        const names = [...new Set(programs.values())].sort(compareCodeUnits).join(", ") || "unknown";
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

/**
 * C:\bs-arm64 with our Wine builtins, and the registry value that selects our OpenXR runtime.
 * host checks that the links to Proton's unix halves resolve where Wine runs (in the Flatpak: on
 * the host, which sees the same paths for the folders BSManager has access to).
 */
export async function setupPrefixRuntime(
    compatDataPath: string,
    protonPath: string,
    runtimeDir: string,
    run: CommandRunner,
    log?: (message: string) => void,
    host: Pick<HostAccess, "isFile"> = localHostAccess(),
): Promise<void> {
    const runtime = prefixRuntimeDir(compatDataPath);
    log?.(`prefix runtime in ${runtime}`);
    const windowsDir = path.join(runtime, "aarch64-windows");
    const unixDir = path.join(runtime, "aarch64-unix");
    await mkdir(windowsDir, { recursive: true });
    await mkdir(unixDir, { recursive: true });
    await forEachSequential(PREFIX_BUILTINS, async name => {
        await copyFile(path.join(runtimeDir, `${name}.dll`), path.join(windowsDir, `${name}.dll`));
        // The Windows halves are built from this Proton's source; reuse its unix halves.
        const link = path.join(unixDir, `${name}.so`);
        const target = path.join(protonUnixLibDir(protonPath), `${name.replace(/_a64$/, "")}.so`);
        await rm(link, { force: true });
        await symlink(target, link);
        if (!(await host.isFile(link))) {
            throw new BsArm64Error(BsArm64ErrorCode.PREFIX_FAILED, `${link} -> ${target}: Proton's ${path.basename(target)} is missing where Wine runs`);
        }
    });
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
