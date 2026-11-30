import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { forEachSequential } from "shared/helpers/promise.helpers";

/**
 * The machine Proton, Wine and Steam run on, as the native ARM64 runtime needs to look at it:
 * this machine, or, in BSManager's Flatpak, the host outside the sandbox. The sandbox has its own
 * /proc (Wine's processes run on the host, so they aren't in it) and only sees the parts of the
 * Steam folder BSManager has access to. See command-runner.ts for the Flatpak's.
 */
export type HostAccess = {
    /** A regular file on the host, following links */
    isFile(file: string): Promise<boolean>;
    /** A text file on the host; null if it is missing or can't be read */
    readText(file: string): Promise<string | null>;
    /** PID -> program name of the host's processes in this Wine prefix */
    prefixPrograms(pfx: string): Promise<Map<number, string>>;
};

/** The files a native launch reads from the Steam client */
export type HostFiles = Pick<HostAccess, "isFile" | "readText">;

/** "C:\windows\system32\services.exe" -> "services.exe" */
export function programName(argv0: string): string {
    return argv0.replaceAll("\\", "/").split("/").pop() ?? "";
}

/** PID -> program name of the processes in this prefix (Proton sets WINEPREFIX to "<pfx>/"). */
export async function runningPrefixPrograms(pfx: string, procRoot = "/proc"): Promise<Map<number, string>> {
    const wanted = new Set([`WINEPREFIX=${pfx}`, `WINEPREFIX=${pfx}/`]);
    const programs = new Map<number, string>();
    const entries = await readdir(procRoot).catch((): string[] => []);
    // One process at a time: a file that can't be read counts as a process that is gone, so reading
    // every /proc entry at once (running out of file descriptors) would miss running programs.
    await forEachSequential(entries.filter(name => /^\d+$/.test(name)), async name => {
        try {
            const environ = (await readFile(path.join(procRoot, name, "environ"))).toString("utf8").split("\0");
            if (environ.some(entry => wanted.has(entry))) {
                const argv0 = (await readFile(path.join(procRoot, name, "cmdline"))).toString("utf8").split("\0")[0];
                programs.set(Number.parseInt(name, 10), programName(argv0));
            }
        } catch {
            // gone, or not ours to read
        }
    });
    return programs;
}

/** This machine; procRoot is /proc (tests use a fake one). */
export function localHostAccess(procRoot = "/proc"): HostAccess {
    return {
        isFile: file => stat(file).then(s => s.isFile(), () => false),
        readText: file => readFile(file, "utf8").catch((): null => null),
        prefixPrograms: pfx => runningPrefixPrograms(pfx, procRoot),
    };
}
