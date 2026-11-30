import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { BsArm64Error, BsArm64ErrorCode } from "./bs-arm64-error";
import { PLAYER_FILES } from "./unity-fetch";

/**
 * runtime.json, written by externals/bs-arm64/build.sh (step_package) next to the DLLs of a
 * runtime release: the pinned versions BSManager needs to install those DLLs, and the SHA-256 of
 * the Unity files it downloads. It replaces bs-arm64's versions.env (pins.py).
 */
export type RuntimeManifest = {
    format: 2;
    /** Release version, e.g. "0.5.0" */
    version: string;
    /** Proton version the DLLs were built against, e.g. "proton-11.0-3" */
    protonTag: string;
    /** Proton versions the DLLs were tested with (includes protonTag); install accepts only these */
    protonVersions: string[];
    unity: {
        /** Unity engine of the ARM64 player, e.g. "6000.0.40f1"; also the install guard */
        version: string;
        changeset: string;
        /** com.unity.xr.openxr package version, e.g. "1.14.3" */
        openxrVersion: string;
        /** SHA-256 (hex) of each of the player's PLAYER_FILES, by path in PLAYER_VARIATION */
        playerSha256: Record<string, string>;
        /** SHA-256 (hex) of the package's UWP UnityOpenXR.dll (OPENXR_MEMBER), before it is patched */
        openxrSha256: string;
    };
    monomodCore: {
        version: string;
        /** Regular expression (Python syntax, also valid in JS) matching the MonoMod.Core.dll builds we replace */
        replaces: string;
    };
    bsVersions: string[];
    bsipaVersions: string[];
    dlls: string[];
};

export const RUNTIME_MANIFEST_FILE = "runtime.json";
export const RUNTIME_MANIFEST_FORMAT = 2;

/** The DLLs install puts in every instance or prefix; every release has them. */
export const REQUIRED_DLLS = [
    "lsteamclient_a64.dll", "wineopenxr_a64.dll", "steam_api64.dll", "openxr_loader.dll",
    "dxgi.dll", "d3d11.dll", "MonoPosixHelper.dll", "LIV_Bridge.dll",
    "ucrtbs64.dll", "vcruntime140.dll", "msvcp140.dll",
] as const;

function isString(value: unknown): value is string {
    return typeof value === "string" && value.length > 0;
}

function isRegExp(source: string): boolean {
    try {
        return new RegExp(source) instanceof RegExp;
    } catch {
        return false;
    }
}

function isSha256(value: unknown): value is string {
    return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/** A SHA-256 for every player file BSManager uses; more are allowed (a newer release may pin more). */
function isPlayerSha256(value: unknown): value is Record<string, string> {
    if (!value || typeof value !== "object" || Array.isArray(value)) { return false; }
    const pins = value as Record<string, unknown>;
    return Object.values(pins).every(isSha256) && PLAYER_FILES.every(file => Object.hasOwn(pins, file));
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every(isString);
}

/** The manifest, checked; throws a plain Error naming the first bad field. */
export function parseRuntimeManifest(json: unknown): RuntimeManifest {
    const m = json as RuntimeManifest;
    const bad = (field: string) => new Error(`runtime.json: missing or invalid "${field}"`);
    if (!m || typeof m !== "object") { throw new Error("runtime.json: not an object"); }
    if (m.format !== RUNTIME_MANIFEST_FORMAT) {
        throw new Error(`runtime.json: format ${String(m.format)} is not supported (expected ${RUNTIME_MANIFEST_FORMAT})`);
    }
    if (!isString(m.version)) { throw bad("version"); }
    if (!isString(m.protonTag)) { throw bad("protonTag"); }
    if (!isStringArray(m.protonVersions) || m.protonVersions.length === 0) { throw bad("protonVersions"); }
    if (!m.unity || !isString(m.unity.version)) { throw bad("unity.version"); }
    if (!isString(m.unity.changeset)) { throw bad("unity.changeset"); }
    if (!isString(m.unity.openxrVersion)) { throw bad("unity.openxrVersion"); }
    if (!isPlayerSha256(m.unity.playerSha256)) { throw bad("unity.playerSha256"); }
    if (!isSha256(m.unity.openxrSha256)) { throw bad("unity.openxrSha256"); }
    if (!m.monomodCore || !isString(m.monomodCore.version)) { throw bad("monomodCore.version"); }
    if (!isString(m.monomodCore.replaces) || !isRegExp(m.monomodCore.replaces)) { throw bad("monomodCore.replaces"); }
    if (!isStringArray(m.bsVersions)) { throw bad("bsVersions"); }
    if (!isStringArray(m.bsipaVersions)) { throw bad("bsipaVersions"); }
    if (!isStringArray(m.dlls)) { throw bad("dlls"); }
    return m;
}

/** runtime.json of an unpacked runtime release. */
export async function readRuntimeManifest(runtimeDir: string): Promise<RuntimeManifest> {
    const file = path.join(runtimeDir, RUNTIME_MANIFEST_FILE);
    try {
        return parseRuntimeManifest(JSON.parse(await readFile(file, "utf8")));
    } catch (error) {
        throw new BsArm64Error(BsArm64ErrorCode.ARTIFACT_MISSING, `${file}: ${(error as Error).message}`, { cause: error });
    }
}

/** Proton's build "proton-11.0-3-arm64" belongs to the tag "proton-11.0-3". */
export function isProtonTested(protonBuild: string, protonVersions: readonly string[]): boolean {
    // Exactly the tag or its ARM64 build ("proton-11.0-3-arm64"), not e.g. "proton-11.0-3-beta-arm64"
    return protonVersions.some(tag => protonBuild === tag || protonBuild === `${tag}-arm64`);
}

/** SHA-256 (hex) of the file, read as a stream */
export function sha256File(file: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const hash = createHash("sha256");
        createReadStream(file)
            .on("data", chunk => hash.update(chunk))
            .on("error", reject)
            .on("end", () => resolve(hash.digest("hex")));
    });
}

/** Files under dir, as paths relative to it with "/" separators. */
async function listRuntimeFiles(dir: string, rel = ""): Promise<string[]> {
    const entries = await readdir(path.join(dir, rel), { withFileTypes: true });
    const nested = await Promise.all(entries.map(entry => {
        const child = rel ? `${rel}/${entry.name}` : entry.name;
        return entry.isDirectory() ? listRuntimeFiles(dir, child) : Promise.resolve([child]);
    }));
    return nested.flat();
}

/**
 * Checks the unpacked runtime against the release's SHA256SUMS (sha256sum format, written by
 * build.sh): every line must be a checksum, every listed file must match, and every file must be
 * listed. Returns what is wrong (paths, or "SHA256SUMS" itself); empty when the runtime is intact.
 */
export async function verifyRuntimeChecksums(runtimeDir: string): Promise<string[]> {
    const sums = await readFile(path.join(runtimeDir, "SHA256SUMS"), "utf8");
    const lines = sums.split("\n").map(line => line.trim()).filter(Boolean);
    const entries = lines.map(line => /^([0-9a-f]{64}) [ *](.+)$/.exec(line));
    if (!entries.length || entries.some(entry => !entry)) {
        return ["SHA256SUMS"];
    }
    // The files are independent: hash them all at once; bad keeps the order of SHA256SUMS
    const ok = await Promise.all(entries.map(async ([, expected, rel]) => {
        const file = path.resolve(runtimeDir, rel);
        if (!file.startsWith(path.resolve(runtimeDir) + path.sep)) { return false; }
        return (await sha256File(file).catch((): string => null)) === expected;
    }));
    const listed = new Set(entries.map(([, , rel]) => rel.replaceAll("\\", "/")));
    const unlisted = (await listRuntimeFiles(runtimeDir)).filter(rel => rel !== "SHA256SUMS" && !listed.has(rel));
    return [...entries.filter((_, i) => !ok[i]).map(([, , rel]) => rel), ...unlisted];
}
