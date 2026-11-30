import { createHash, randomUUID } from "node:crypto";
import { copyFile, FileHandle, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { errorMessage } from "shared/helpers/error.helpers";
import { forEachSequential, someSequential } from "shared/helpers/promise.helpers";
import { BsArm64Error, BsArm64ErrorCode } from "./bs-arm64-error";
import { patchUnityOpenXr } from "./openxr-patch";
import { type RuntimeManifest, sha256File } from "./runtime-manifest";
import { readTgzMember } from "./tgz";
import { extractUnityPkg } from "./unity-pkg";

/**
 * The parts we may not redistribute, downloaded from Unity's servers into BSManager's cache:
 * the Windows ARM64 player of the game's Unity version, and Unity's OpenXR plugin (ARM64).
 * Port of bs-arm64's fetch.py; the cache layout is the same as bs-arm64's (~/.cache/bs-arm64).
 * Every file is checked against the SHA-256 pinned in runtime.json before it is used, also when it
 * comes from the cache.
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
    /** Other caches with the same layout to copy an already extracted player from (e.g. bs-arm64's ~/.cache/bs-arm64) */
    reuseCacheDirs?: string[];
    log?: (message: string) => void;
    onProgress?: (step: FetchStep, done: number, total: number) => void;
};

export type FetchedUnityParts = {
    /** Dir with PLAYER_FILES */
    playerDir: string;
    /** Patched UnityOpenXR.dll, written again on every fetch */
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

function openxrCacheDir(cacheDir: string, openxrVersion: string): string {
    return path.join(cacheDir, `unity-openxr-${openxrVersion}`);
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

/** The PLAYER_FILES under the player dir root that are missing or don't match their pinned SHA-256. */
async function unverifiedPlayerFiles(root: string, pins: Record<string, string>): Promise<string[]> {
    const ok = await Promise.all(PLAYER_FILES.map(async name => {
        const hash = await sha256File(path.join(root, PLAYER_VARIATION, name)).catch((): string => null);
        return hash !== null && hash === pins[name];
    }));
    return PLAYER_FILES.filter((_, i) => !ok[i]);
}

/** Writes data to file through a temporary file, so file is either complete or unchanged. */
async function writeFileAtomic(file: string, data: Buffer): Promise<void> {
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
        await writeFile(tmp, data);
        await rename(tmp, file);
    } finally {
        await rm(tmp, { force: true });
    }
}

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
 * Copies the player from the cache other into tmp and checks it; false (and nothing in tmp) if
 * other doesn't have all of its files, they don't match their pins, or copying fails.
 */
async function copyPlayerFromCache(options: FetchUnityOptions, other: string, tmp: string): Promise<boolean> {
    const { unity, log } = options;
    const source = playerCacheDir(other, unity.version);
    const present = await Promise.all(PLAYER_FILES.map(name => isFile(path.join(source, PLAYER_VARIATION, name))));
    if (!present.every(Boolean)) { return false; }
    try {
        await forEachSequential(PLAYER_FILES, async name => {
            const dest = path.join(tmp, PLAYER_VARIATION, name);
            await mkdir(path.dirname(dest), { recursive: true });
            await copyFile(path.join(source, PLAYER_VARIATION, name), dest);
        });
        const bad = await unverifiedPlayerFiles(tmp, unity.playerSha256);
        if (!bad.length) { return true; }
        log?.(`Unity ${unity.version} player in ${other} not reused: checksum mismatch for ${bad.join(", ")}`);
    } catch {
        // fall back to extracting
    }
    await rm(tmp, { recursive: true, force: true });
    return false;
}

async function extractPlayer(options: FetchUnityOptions, tmp: string): Promise<void> {
    const { unity, log } = options;
    log?.(`Unity ${unity.version} Windows ARM64 player (reads the ~500 MB package, keeps ~40 MB)`);
    const source = options.unitySource || unityPlayerPackageUrl(unity);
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
    const bad = await unverifiedPlayerFiles(tmp, unity.playerSha256);
    if (bad.length) {
        throw downloadFailed(`checksum mismatch: ${bad.join(", ")} from ${source} doesn't match the SHA-256 pinned in runtime.json`);
    }
}

/**
 * The cached player if every file matches its pin; else copied from another cache or extracted
 * from the source into a temporary dir, checked there, and only then moved into the cache.
 */
async function fetchPlayer(options: FetchUnityOptions): Promise<string> {
    const { cacheDir, unity, log } = options;
    const player = playerCacheDir(cacheDir, unity.version);
    const playerDir = path.join(player, PLAYER_VARIATION);
    const bad = await unverifiedPlayerFiles(player, unity.playerSha256);
    if (!bad.length) { return playerDir; }
    if (await stat(player).then(() => true, () => false)) {
        log?.(`cached Unity ${unity.version} player discarded: ${bad.join(", ")} missing or checksum mismatch`);
        await rm(player, { recursive: true, force: true });
    }

    const tmp = `${player}.tmp`;
    await rm(tmp, { recursive: true, force: true });
    try {
        const others = (options.reuseCacheDirs ?? []).filter(other => path.resolve(other) !== path.resolve(cacheDir));
        if (await someSequential(others, other => copyPlayerFromCache(options, other, tmp))) {
            log?.(`Unity ${unity.version} Windows ARM64 player reused from bs-arm64's cache`);
        } else {
            await extractPlayer(options, tmp);
        }
        await rm(player, { recursive: true, force: true });
        await rename(tmp, player);
    } catch (error) {
        await rm(tmp, { recursive: true, force: true });
        throw error;
    }
    return playerDir;
}

/** The package's UWP UnityOpenXR.dll if it matches its pin; reads the source otherwise. */
async function readOpenXrUwpDll(options: FetchUnityOptions, cached: string): Promise<Buffer> {
    const { unity, log } = options;
    const pin = unity.openxrSha256;
    const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
    const cachedDll = await readFile(cached).catch((): Buffer => null);
    if (cachedDll && sha256(cachedDll) === pin) { return cachedDll; }
    if (cachedDll) { log?.(`cached Unity OpenXR ${unity.openxrVersion} plugin discarded: checksum mismatch`); }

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
    if (sha256(uwpDll) !== pin) {
        throw downloadFailed(`checksum mismatch: ${OPENXR_MEMBER} from ${source} doesn't match the SHA-256 pinned in runtime.json`);
    }
    await mkdir(path.dirname(cached), { recursive: true });
    await writeFileAtomic(cached, uwpDll);
    return uwpDll;
}

/**
 * Caches the unpatched UWP DLL, which can be checked against its pin, and patches it on every
 * fetch. bs-arm64's cache has only the patched DLL, so it isn't reused.
 */
async function fetchOpenXr(options: FetchUnityOptions): Promise<string> {
    const { cacheDir, unity } = options;
    const dir = openxrCacheDir(cacheDir, unity.openxrVersion);
    const uwpDll = await readOpenXrUwpDll(options, path.join(dir, "UnityOpenXR.uwp.dll"));
    let patched: Buffer;
    try {
        patched = patchUnityOpenXr(uwpDll);
    } catch (error) {
        throw downloadFailed(`patching UnityOpenXR.dll failed: ${(error as Error).message}`, error);
    }
    const openxr = path.join(dir, "UnityOpenXR.dll");
    await writeFileAtomic(openxr, patched);
    return openxr;
}

/** Fetch the missing files into the cache; files already there and matching their pins are reused without reading the sources. */
export async function fetchUnityParts(options: FetchUnityOptions): Promise<FetchedUnityParts> {
    await mkdir(options.cacheDir, { recursive: true });
    const playerDir = await fetchPlayer(options);
    const openxrDll = await fetchOpenXr(options);
    options.log?.(`fetched into ${options.cacheDir}`);
    return { playerDir, openxrDll };
}
