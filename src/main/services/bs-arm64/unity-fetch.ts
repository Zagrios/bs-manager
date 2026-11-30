import { randomUUID } from "node:crypto";
import { copyFile, FileHandle, mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { errorMessage } from "shared/helpers/error.helpers";
import { forEachSequential, someSequential } from "shared/helpers/promise.helpers";
import { BsArm64Error, BsArm64ErrorCode } from "./bs-arm64-error";
import { patchUnityOpenXr } from "./openxr-patch";
import { RuntimeManifest } from "./runtime-manifest";
import { readTgzMember } from "./tgz";
import { extractUnityPkg } from "./unity-pkg";

/**
 * The parts we may not redistribute, downloaded from Unity's servers into BSManager's cache:
 * the Windows ARM64 player of the game's Unity version, and Unity's OpenXR plugin (ARM64).
 * Port of bs-arm64's fetch.py; the cache layout is the same as bs-arm64's (~/.cache/bs-arm64).
 */

export const PLAYER_VARIATION = "Variations/win_arm64_player_nondevelopment_mono";
export const PLAYER_FILES = [
    "WindowsPlayer.exe", "UnityPlayer.dll", "UnityCrashHandler64.exe",
    "MonoBleedingEdge/EmbedRuntime/mono-2.0-bdwgc.dll",
] as const;
export const OPENXR_MEMBER = "package/Runtime/universalwindows/arm64/UnityOpenXR.dll";

/** Downloads url into the file dest (which must not be kept on failure), reporting bytes received. */
export type Downloader = (url: string, dest: string, onProgress?: (done: number, total: number) => void) => Promise<void>;

export type FetchStep = "unity-download" | "unity-extract" | "openxr-download";

export type FetchUnityOptions = {
    /** Cache dir, e.g. <BSManager cache>/bs-arm64 */
    cacheDir: string;
    unity: RuntimeManifest["unity"];
    download: Downloader;
    /** Local .pkg path or HTTP(S) URL instead of Unity's (bs-arm64's --unity-src) */
    unitySource?: string;
    /** Local .tgz path or HTTP(S) URL instead of Unity's (bs-arm64's --openxr-src) */
    openxrSource?: string;
    /** Other caches with the same layout to copy already extracted files from (e.g. bs-arm64's ~/.cache/bs-arm64) */
    reuseCacheDirs?: string[];
    log?: (message: string) => void;
    onProgress?: (step: FetchStep, done: number, total: number) => void;
};

export type FetchedUnityParts = {
    /** Dir with PLAYER_FILES */
    playerDir: string;
    /** Patched UnityOpenXR.dll */
    openxrDll: string;
};

export function unityPlayerPackageUrl(unity: RuntimeManifest["unity"]): string {
    return `https://download.unity3d.com/download_unity/${unity.changeset}/MacEditorTargetInstaller/`
        + `UnitySetup-Windows-Mono-Support-for-Editor-${unity.version}.pkg`;
}

export function unityOpenXrPackageUrl(openxrVersion: string): string {
    return `https://download.packages.unity.com/com.unity.xr.openxr/-/com.unity.xr.openxr-${openxrVersion}.tgz`;
}

/** bs-arm64's cache, where its installer left the extracted files (XDG_CACHE_HOME or ~/.cache) */
export function legacyBsArm64CacheDir(env: NodeJS.ProcessEnv = process.env): string {
    return path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "bs-arm64");
}

function playerCacheDir(cacheDir: string, unityVersion: string): string {
    return path.join(cacheDir, `unity-${unityVersion}`);
}

function openxrCacheFile(cacheDir: string, openxrVersion: string): string {
    return path.join(cacheDir, `unity-openxr-${openxrVersion}`, "UnityOpenXR.dll");
}

function isFile(file: string): Promise<boolean> {
    return stat(file).then(s => s.isFile(), () => false);
}

function isUrl(source: string): boolean {
    return /^https?:\/\//i.test(source);
}

function expandHome(source: string): string {
    return source === "~" || source.startsWith("~/") ? path.join(os.homedir(), source.slice(1)) : source;
}

const downloadFailed = (message: string, cause?: unknown) => new BsArm64Error(BsArm64ErrorCode.DOWNLOAD_FAILED, message, { cause });

/**
 * Calls read with the opened package: a local file, or a URL downloaded into a temporary file in
 * the cache (BSManager's downloads go to files), removed afterwards.
 */
async function withSource<T>(
    source: string,
    options: FetchUnityOptions,
    step: FetchStep,
    read: (file: FileHandle) => Promise<T>,
): Promise<T> {
    let file: string;
    let temporary: string | null = null;
    if (isUrl(source)) {
        const downloads = path.join(options.cacheDir, "downloads");
        await mkdir(downloads, { recursive: true });
        temporary = path.join(downloads, `${randomUUID()}.part`);
        try {
            await options.download(source, temporary, (done, total) => options.onProgress?.(step, done, total));
        } catch (error) {
            await rm(temporary, { force: true });
            throw downloadFailed(`downloading ${source} failed: ${errorMessage(error)}`, error);
        }
        file = temporary;
    } else {
        file = expandHome(source);
    }
    try {
        let handle: FileHandle;
        try {
            handle = await open(file, "r");
        } catch (error) {
            throw downloadFailed(`opening package ${source} failed: ${(error as Error).message}`, error);
        }
        try {
            return await read(handle);
        } finally {
            await handle.close();
        }
    } finally {
        if (temporary) { await rm(temporary, { force: true }); }
    }
}

/**
 * Copies the files rel from the cache other into cacheDir, in order (the last one marks them
 * complete); false if other doesn't have all of them or copying fails.
 */
async function copyFromCache(rel: string[], cacheDir: string, other: string): Promise<boolean> {
    const present = await Promise.all(rel.map(file => isFile(path.join(other, file))));
    if (!present.every(Boolean)) { return false; }
    const tmp = path.join(cacheDir, `copy-${randomUUID()}.tmp`);
    try {
        await forEachSequential(rel, async file => {
            await mkdir(path.dirname(path.join(tmp, file)), { recursive: true });
            await copyFile(path.join(other, file), path.join(tmp, file));
        });
        await forEachSequential(rel, async file => {
            await mkdir(path.dirname(path.join(cacheDir, file)), { recursive: true });
            await rename(path.join(tmp, file), path.join(cacheDir, file));
        });
        return true;
    } catch {
        return false; // fall back to downloading
    } finally {
        await rm(tmp, { recursive: true, force: true });
    }
}

/** Copies rel from the first of the other caches that has it; false if none does. */
function copyFromOtherCache(rel: string[], cacheDir: string, others: readonly string[]): Promise<boolean> {
    const candidates = others.filter(other => path.resolve(other) !== path.resolve(cacheDir));
    return someSequential(candidates, other => copyFromCache(rel, cacheDir, other));
}

async function fetchPlayer(options: FetchUnityOptions): Promise<string> {
    const { cacheDir, unity, log } = options;
    const player = playerCacheDir(cacheDir, unity.version);
    const playerDir = path.join(player, PLAYER_VARIATION);
    if (await isFile(path.join(playerDir, "UnityPlayer.dll"))) { return playerDir; }

    // UnityPlayer.dll last: it marks the cached player as complete
    const relFiles = [...PLAYER_FILES.filter(file => file !== "UnityPlayer.dll"), "UnityPlayer.dll"]
        .map(file => path.join(path.basename(player), PLAYER_VARIATION, file));
    if (await copyFromOtherCache(relFiles, cacheDir, options.reuseCacheDirs ?? [])) {
        log?.(`Unity ${unity.version} Windows ARM64 player reused from bs-arm64's cache`);
        return playerDir;
    }

    log?.(`Unity ${unity.version} Windows ARM64 player (reads the ~500 MB package, keeps ~40 MB)`);
    const source = options.unitySource || unityPlayerPackageUrl(unity);
    const tmp = `${player}.tmp`;
    await rm(tmp, { recursive: true, force: true });
    try {
        await withSource(source, options, "unity-download", async file => {
            try {
                await extractUnityPkg(file.createReadStream({ autoClose: false }), tmp,
                    PLAYER_FILES.map(name => `${PLAYER_VARIATION}/${name}`),
                    (done, total) => options.onProgress?.("unity-extract", done, total));
            } catch (error) {
                throw downloadFailed(`reading ${source} failed: ${(error as Error).message}`, error);
            }
        });
        const present = await Promise.all(PLAYER_FILES.map(name => isFile(path.join(tmp, PLAYER_VARIATION, name))));
        const missing = PLAYER_FILES.filter((_, i) => !present[i]);
        if (missing.length) { throw downloadFailed(`${source} has no ${missing.join(", ")}`); }
        await rm(player, { recursive: true, force: true });
        await rename(tmp, player);
    } catch (error) {
        await rm(tmp, { recursive: true, force: true });
        throw error;
    }
    return playerDir;
}

async function fetchOpenXr(options: FetchUnityOptions): Promise<string> {
    const { cacheDir, unity, log } = options;
    const openxr = openxrCacheFile(cacheDir, unity.openxrVersion);
    if (await isFile(openxr)) { return openxr; }

    const rel = path.relative(cacheDir, openxr);
    if (await copyFromOtherCache([rel], cacheDir, options.reuseCacheDirs ?? [])) {
        log?.(`Unity OpenXR ${unity.openxrVersion} ARM64 plugin reused from bs-arm64's cache`);
        return openxr;
    }

    log?.(`Unity OpenXR ${unity.openxrVersion} ARM64 plugin`);
    const source = options.openxrSource || unityOpenXrPackageUrl(unity.openxrVersion);
    const uwpDll = await withSource(source, options, "openxr-download", async file => {
        try {
            return await readTgzMember(file.createReadStream({ autoClose: false }), OPENXR_MEMBER);
        } catch (error) {
            throw downloadFailed(`reading ${source} failed: ${(error as Error).message}`, error);
        }
    });
    if (!uwpDll) { throw downloadFailed(`${source} has no ${OPENXR_MEMBER}`); }
    let patched: Buffer;
    try {
        patched = patchUnityOpenXr(uwpDll);
    } catch (error) {
        throw downloadFailed(`patching UnityOpenXR.dll from ${source} failed: ${(error as Error).message}`, error);
    }
    await mkdir(path.dirname(openxr), { recursive: true });
    const tmp = openxr.replace(/\.dll$/, ".tmp");
    await writeFile(tmp, patched);
    await rename(tmp, openxr);
    return openxr;
}

/** Fetch the missing files into the cache; files already there are reused without reading the sources. */
export async function fetchUnityParts(options: FetchUnityOptions): Promise<FetchedUnityParts> {
    await mkdir(options.cacheDir, { recursive: true });
    const playerDir = await fetchPlayer(options);
    const openxrDll = await fetchOpenXr(options);
    options.log?.(`fetched into ${options.cacheDir}`);
    return { playerDir, openxrDll };
}
