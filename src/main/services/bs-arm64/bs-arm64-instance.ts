import { Stats } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, rmdir, stat, unlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { forEachSequential } from "shared/helpers/promise.helpers";
import { compareCodeUnits } from "shared/helpers/string.helpers";

/**
 * A Beat Saber folder (a BSManager instance): its versions, and the record of what the native
 * ARM64 runtime install changed. Port of bs-arm64's instance.py.
 *
 * The record lives in <instance>/.bs-arm64/, in the format bs-arm64 0.3 and 0.4 wrote, so an
 * instance installed by those releases can be reinstalled and uninstalled here:
 *   backup/<path>    the original file for every file we replaced
 *   added            files we added (one relative path per line), removed on uninstall
 *   installed        Beat Saber version at install time; present = installed
 *   mods             1 = installed with the BSIPA fixes, 0 = without mods (absent = 1)
 *   proton-version   Proton build the instance was installed with
 */

export const STATE_DIR = ".bs-arm64";
export const GAME_DATA = "Beat Saber_Data/globalgamemanagers";
/** Where the ARM64 player looks for native plugins */
export const ARM64_PLUGINS = "Beat Saber_Data/Plugins/ARM64";

// Unity's build string, e.g. "1.44.1_20239" (as BSManager reads it), and engine, e.g. "6000.0.40f1"
// (?<!\d): a match never starts inside a number (the leftmost match can't anyway), so a long run of
// digits is tried once, not from each of its digits.
const GAME_VERSION = /(?<!\d)\d+\.\d+\.\d+_\d+/;
const ENGINE_VERSION = /\d{4}\.\d+\.\d+f\d+/;

function statOrNull(file: string): Promise<Stats | null> {
    return stat(file).catch((): Stats => null);
}

async function exists(file: string): Promise<boolean> {
    return !!(await statOrNull(file));
}

async function isFile(file: string): Promise<boolean> {
    return !!(await statOrNull(file))?.isFile();
}

/** Copy with the source's mode and times, like Python's shutil.copy2 (used for backups). */
async function copyPreserving(src: string, dst: string): Promise<void> {
    await copyFile(src, dst);
    const { atime, mtime } = await stat(src);
    await utimes(dst, atime, mtime);
}

async function sameContent(a: string, b: string): Promise<boolean> {
    const [first, second] = await Promise.all([readFile(a), readFile(b)]);
    return first.equals(second);
}

async function listFiles(dir: string, rel = ""): Promise<string[]> {
    const entries = await readdir(path.join(dir, rel), { withFileTypes: true }).catch((): never[] => []);
    const files = await Promise.all(entries.map(async (entry): Promise<string[]> => {
        const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { return listFiles(dir, entryRel); }
        return (await isFile(path.join(dir, entryRel))) ? [entryRel] : [];
    }));
    return files.flat();
}

export class BsArm64Instance {
    public constructor(public readonly path: string) {}

    public get stateDir(): string {
        return path.join(this.path, STATE_DIR);
    }

    public get backupDir(): string {
        return path.join(this.stateDir, "backup");
    }

    private file(rel: string): string {
        return path.join(this.path, ...rel.split("/"));
    }

    private backup(rel: string): string {
        return path.join(this.backupDir, ...rel.split("/"));
    }

    public isBeatSaber(): Promise<boolean> {
        return isFile(this.file(GAME_DATA));
    }

    private gameData(): Promise<string> {
        // latin1 keeps one char per byte, so the regular expressions see the raw bytes
        return readFile(this.file(GAME_DATA)).then(data => data.toString("latin1"), () => "");
    }

    /** E.g. "1.44.1". BeatSaberVersion.txt only exists after the game or BSIPA ran once. */
    public async gameVersion(): Promise<string> {
        const match = GAME_VERSION.exec(await this.gameData());
        if (match) { return match[0].split("_")[0]; }
        return (await this.readFile("BeatSaberVersion.txt")).split("_")[0] || "unknown";
    }

    /** Unity engine the game was built with: the native runtime is engine-specific, so install checks this. */
    public async engineVersion(): Promise<string | null> {
        return ENGINE_VERSION.exec(await this.gameData())?.[0] ?? null;
    }

    /** BSIPA's Doorstop (winhttp.dll) is the mod loader's entry point. */
    public hasBsipa(): Promise<boolean> {
        return isFile(this.file("winhttp.dll"));
    }

    public readFile(rel: string): Promise<string> {
        return readFile(this.file(rel), "utf8").then(text => text.trim(), () => "");
    }

    // --- install record ------------------------------------------------------------------------

    public isInstalled(): Promise<boolean> {
        return isFile(path.join(this.stateDir, "installed"));
    }

    /** Any install record, also of an install that didn't finish: restoreAll() can undo it. */
    public hasRecord(): Promise<boolean> {
        return exists(this.stateDir);
    }

    public readState(name: string): Promise<string | null> {
        return readFile(path.join(this.stateDir, name), "utf8").then(text => text.trim(), (): null => null);
    }

    public async writeState(name: string, value: string): Promise<void> {
        await mkdir(this.stateDir, { recursive: true });
        await writeFile(path.join(this.stateDir, name), `${value}\n`);
    }

    /** Installed with mod support; an install from before the "mods" record had it. */
    public async modsEnabled(): Promise<boolean> {
        return (await this.readState("mods")) !== "0";
    }

    public async added(): Promise<string[]> {
        return ((await this.readState("added")) ?? "").split("\n").filter(Boolean);
    }

    private async setAdded(files: string[]): Promise<void> {
        await mkdir(this.stateDir, { recursive: true });
        await writeFile(path.join(this.stateDir, "added"), files.map(file => `${file}\n`).join(""));
    }

    // --- changing files ------------------------------------------------------------------------

    /** Put src at rel. The first time, back up the original, or record the file as ours. */
    public async installFile(src: string, rel: string): Promise<void> {
        const dst = this.file(rel);
        const bak = this.backup(rel);
        const added = await this.added();
        if (!added.includes(rel) && !(await exists(bak))) {
            if (await exists(dst)) {
                await mkdir(path.dirname(bak), { recursive: true });
                await copyPreserving(dst, bak);
            } else {
                await this.setAdded([...added, rel]);
            }
        }
        await mkdir(path.dirname(dst), { recursive: true });
        await copyFile(src, dst);
    }

    /** Replace one of BSIPA's files. Keeps the first backup: that's BSIPA's original, not an earlier build of ours. */
    public async swapBsipaFile(rel: string, src: string): Promise<void> {
        const dst = this.file(rel);
        if (await sameContent(dst, src)) { return; }
        const bak = this.backup(rel);
        if (!(await exists(bak))) {
            await mkdir(path.dirname(bak), { recursive: true });
            await copyPreserving(dst, bak);
        }
        await copyFile(src, dst);
    }

    /** Copy the backup of rel back if it differs. True if it did. */
    public async restore(rel: string): Promise<boolean> {
        const bak = this.backup(rel);
        const dst = this.file(rel);
        if (await isFile(bak) && await isFile(dst) && !(await sameContent(bak, dst))) {
            await copyPreserving(bak, dst);
            return true;
        }
        return false;
    }

    /**
     * Uninstall: copy every backup back, remove the files we added, drop the record.
     * Files in skipMissing are only restored while they still exist (BSIPA's own files:
     * uninstalling BSIPA removes them).
     */
    public async restoreAll(skipMissing: readonly string[]): Promise<void> {
        const backups = (await listFiles(this.backupDir)).sort(compareCodeUnits);
        await forEachSequential(backups, async rel => {
            if (skipMissing.includes(rel) && !(await exists(this.file(rel)))) { return; }
            await mkdir(path.dirname(this.file(rel)), { recursive: true });
            await copyPreserving(this.backup(rel), this.file(rel));
        });
        await Promise.all((await this.added()).map(rel => unlink(this.file(rel)).catch((): void => undefined)));
        await rmdir(this.file(ARM64_PLUGINS)).catch((): void => undefined);
        await rm(this.stateDir, { recursive: true, force: true });
    }

    /** Content of a file in the instance, or null if it isn't a regular file. */
    public readBytes(rel: string): Promise<Buffer | null> {
        return readFile(this.file(rel)).catch((): null => null);
    }

    public isFile(rel: string): Promise<boolean> {
        return isFile(this.file(rel));
    }
}
