import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { forEachSequential } from "shared/helpers/promise.helpers";
import { errorMessage } from "shared/helpers/error.helpers";
import { BsArm64Error, BsArm64ErrorCode } from "./bs-arm64-error";
import { ARM64_PLUGINS, BsArm64Instance } from "./bs-arm64-instance";
import { createPrefix, prefixExists, prefixPfx, prefixRuntimeProton, setupPrefixRuntime, waitPrefixIdle } from "./bs-arm64-prefix";
import { HostAccess } from "./host-access";
import { CommandRunner, isArm64Proton, protonBuild, requireArm64Proton } from "./proton-build";
import { isProtonTested, readRuntimeManifest, REQUIRED_DLLS, RuntimeManifest } from "./runtime-manifest";
import { Downloader, fetchUnityParts, FetchStep } from "./unity-fetch";

/**
 * Install / uninstall the native ARM64 runtime into a Beat Saber instance, and its status: swap
 * the x64 game files for ARM64 ones (with a backup) and set up the prefix. Port of bs-arm64's
 * install.py and report.status.
 */

/** BSIPA's files we replace; uninstalling BSIPA removes them, so only restore them while present. */
export const BSIPA_FILES = ["winhttp.dll", "Libs/MonoMod.Core.dll"] as const;

/** Where things are, and how to reach the outside world. */
export type BsArm64Environment = {
    /** Unpacked runtime release: the DLLs and runtime.json */
    runtimeDir: string;
    /** Proton install (the folder with `proton` and `version`) */
    protonPath: string;
    /** STEAM_COMPAT_DATA_PATH of BSManager's prefix */
    compatDataPath: string;
    /** Steam client root (STEAM_COMPAT_CLIENT_INSTALL_PATH) */
    steamRoot: string;
    /** Where Proton runs (in the Flatpak: the host); default this machine */
    host?: HostAccess;
    /** /proc, to find programs running in the prefix without host (tests use a fake one) */
    procRoot?: string;
    /** How long to wait for programs in the prefix to exit (default 30 s) */
    idleTimeoutMs?: number;
    log?: (message: string) => void;
    warn?: (message: string) => void;
};

export type BsArm64InstallOptions = BsArm64Environment & {
    /** With BSIPA's ARM64 fixes (if BSIPA is installed); without, the game always starts without mods */
    mods: boolean;
    /** Cache for the Unity downloads, e.g. <BSManager cache>/bs-arm64 */
    cacheDir: string;
    download: Downloader;
    run: CommandRunner;
    /** runtime.json of runtimeDir, if already read */
    manifest?: RuntimeManifest;
    unitySource?: string;
    openxrSource?: string;
    reuseCacheDirs?: string[];
    onProgress?: (step: FetchStep, done: number, total: number) => void;
};

/** The instance's state; the fields of bs-arm64's `status --json` (its "api" field dropped). */
export type BsArm64Status = {
    /** runtime.json version; null when no runtime is given */
    version: string | null;
    gameVersion: string;
    engine: string | null;
    engineSupported: boolean;
    bsipa: boolean;
    installed: boolean;
    mods: boolean;
    /** Proton build the instance was installed with */
    installedProton: string | null;
    /** Build of the selected Proton */
    protonBuild: string;
    protonArm64: boolean;
    protonTested: boolean;
    prefixExists: boolean;
    /** Proton build the prefix runtime was set up for */
    runtimeProton: string | null;
    /** Launch works without running install again */
    ready: boolean;
};

function isFile(file: string): Promise<boolean> {
    return stat(file).then(s => s.isFile(), () => false);
}

/** The instance, checked: install, uninstall, status and launch all need a Beat Saber folder. */
export async function openBsArm64Instance(instancePath: string): Promise<BsArm64Instance> {
    const instance = new BsArm64Instance(path.resolve(instancePath));
    if (!(await instance.isBeatSaber())) {
        throw new BsArm64Error(BsArm64ErrorCode.NOT_AN_INSTANCE,
            `${instancePath} is not a Beat Saber folder (no Beat Saber_Data/globalgamemanagers)`);
    }
    return instance;
}

export async function installBsArm64Runtime(instancePath: string, options: BsArm64InstallOptions): Promise<void> {
    const { runtimeDir: a, protonPath, compatDataPath, log } = options;
    const instance = await openBsArm64Instance(instancePath);
    const manifest = options.manifest ?? await readRuntimeManifest(a);

    // Everything that can fail is checked before the instance is changed.
    const engine = await instance.engineVersion();
    if (engine !== manifest.unity.version) {
        throw new BsArm64Error(BsArm64ErrorCode.UNSUPPORTED_ENGINE,
            `instance is Unity ${engine || "unknown"} (Beat Saber ${await instance.gameVersion()}); `
            + `this runtime is built for Unity ${manifest.unity.version}`);
    }
    // lsteamclient_a64/wineopenxr_a64 talk to this Proton's unix libraries: only tested builds.
    const build = await protonBuild(protonPath);
    if (!isProtonTested(build, manifest.protonVersions)) {
        throw new BsArm64Error(BsArm64ErrorCode.PROTON_UNTESTED,
            `Proton is ${build}, but this runtime was tested with ${manifest.protonVersions.join(" ")} only; `
            + "wait for a runtime that supports it");
    }
    const present = await Promise.all(REQUIRED_DLLS.map(name => isFile(path.join(a, name))));
    const missing = REQUIRED_DLLS.find((_, i) => !present[i]);
    if (missing) {
        throw new BsArm64Error(BsArm64ErrorCode.ARTIFACT_MISSING, `${path.join(a, missing)} missing; the runtime is incomplete`);
    }
    await requireArm64Proton(protonPath);
    if (!(await prefixExists(compatDataPath))) {
        log?.(`creating the Wine prefix in ${compatDataPath}`);
        await createPrefix(compatDataPath, protonPath, options.steamRoot, options.run);
    }
    await waitPrefixIdle(prefixPfx(compatDataPath), { timeoutMs: options.idleTimeoutMs, host: options.host, procRoot: options.procRoot, log });
    const fetched = await fetchUnityParts({
        cacheDir: options.cacheDir,
        unity: manifest.unity,
        download: options.download,
        unitySource: options.unitySource,
        openxrSource: options.openxrSource,
        reuseCacheDirs: options.reuseCacheDirs,
        log,
        onProgress: options.onProgress,
    });

    // From here on the instance changes. A failure puts the x64 files back from the backups made so
    // far (else the x64 launch that follows would start the ARM64 player), then reports the error.
    try {
        log?.(`installing into ${instance.path}`);
        const player = fetched.playerDir;
        // Unity engine (ARM64 player of the same Unity version the game was built with)
        await instance.installFile(path.join(player, "WindowsPlayer.exe"), "Beat Saber.exe");
        await instance.installFile(path.join(player, "UnityPlayer.dll"), "UnityPlayer.dll");
        await instance.installFile(path.join(player, "UnityCrashHandler64.exe"), "UnityCrashHandler64.exe");
        const mono = "MonoBleedingEdge/EmbedRuntime";
        await instance.installFile(path.join(player, mono, "mono-2.0-bdwgc.dll"), `${mono}/mono-2.0-bdwgc.dll`);
        await instance.installFile(path.join(a, "MonoPosixHelper.dll"), `${mono}/MonoPosixHelper.dll`);
        // Graphics (app dir wins over the ARM64EC DXVK Proton puts in system32)
        await instance.installFile(path.join(a, "dxgi.dll"), "dxgi.dll");
        await instance.installFile(path.join(a, "d3d11.dll"), "d3d11.dll");
        // Private Wine CRT: the wrappers import ucrtbs64 instead of the shared ucrtbase.
        // No runtime registry overrides or Proton/prefix DLL replacement are needed.
        // (one at a time, like every installFile: each one updates the install record)
        await instance.installFile(path.join(a, "ucrtbs64.dll"), "ucrtbs64.dll");
        await instance.installFile(path.join(a, "vcruntime140.dll"), "vcruntime140.dll");
        await instance.installFile(path.join(a, "msvcp140.dll"), "msvcp140.dll");
        // Native plugins, looked up by the ARM64 player in Plugins/ARM64
        await instance.installFile(path.join(a, "steam_api64.dll"), `${ARM64_PLUGINS}/steam_api64.dll`);
        // The game's LIV SDK has an x64-only bridge; without this stub it throws every frame
        await instance.installFile(path.join(a, "LIV_Bridge.dll"), `${ARM64_PLUGINS}/LIV_Bridge.dll`);
        await instance.installFile(fetched.openxrDll, `${ARM64_PLUGINS}/UnityOpenXR.dll`);
        await instance.installFile(path.join(a, "openxr_loader.dll"), `${ARM64_PLUGINS}/openxr_loader.dll`);
        // UnityOpenXR (UWP build) loads the loader by bare name: must be next to the exe
        await instance.installFile(path.join(a, "openxr_loader.dll"), "openxr_loader.dll");

        if (options.mods) {
            await installBsipaFixes(instance, a, manifest, options);
        } else {
            await restoreBsipaFiles(instance, log);
        }
        await instance.writeState("mods", options.mods ? "1" : "0");
        await setupPrefixRuntime(compatDataPath, protonPath, a, options.run, log, options.host);
        await instance.writeState("proton-version", build);
        await instance.writeState("installed", await instance.gameVersion());
    } catch (error) {
        log?.(`install failed, restoring the x64 files: ${errorMessage(error)}`);
        await instance.restoreAll(BSIPA_FILES).catch(restoreError => log?.(`could not restore the x64 files: ${errorMessage(restoreError)}`));
        throw error;
    }
    log?.("done");
}

export async function uninstallBsArm64Runtime(
    instancePath: string,
    options: Pick<BsArm64Environment, "compatDataPath" | "host" | "procRoot" | "idleTimeoutMs" | "log">,
): Promise<void> {
    const instance = await openBsArm64Instance(instancePath);
    // Also an install that didn't finish (e.g. BSManager was closed during it)
    if (!(await instance.hasRecord())) {
        throw new BsArm64Error(BsArm64ErrorCode.NOT_INSTALLED, `${instance.path} has no native ARM64 runtime install`);
    }
    await waitPrefixIdle(prefixPfx(options.compatDataPath), {
        timeoutMs: options.idleTimeoutMs, host: options.host, procRoot: options.procRoot, log: options.log,
    });
    options.log?.(`restoring x64 files in ${instance.path}`);
    await instance.restoreAll(BSIPA_FILES);
    options.log?.("done (the prefix runtime is left in place)");
}

/**
 * BSIPA (mod loader) needs two ARM64 fixes; applied only when BSIPA is installed.
 * Install must run again after (re)installing BSIPA, since IPA.exe copies its x64 files back.
 *  - Doorstop (winhttp.dll): its x64 build can't load into the ARM64 player.
 *  - MonoMod.Core.dll: BSIPA's 1.3.3 has no Windows ARM64 ABI; upstream 1.3.4 fixes it.
 */
async function installBsipaFixes(instance: BsArm64Instance, a: string, manifest: RuntimeManifest, options: BsArm64InstallOptions): Promise<void> {
    if (!(await instance.hasBsipa())) { return; }
    const { log } = options;
    const doorstop = path.join(a, "winhttp.dll");
    if (!(await isFile(doorstop))) {
        throw new BsArm64Error(BsArm64ErrorCode.ARTIFACT_MISSING, `BSIPA is installed but ${doorstop} is missing; the runtime is incomplete`);
    }
    log?.("BSIPA found: installing the ARM64 Doorstop (winhttp.dll)");
    await instance.swapBsipaFile("winhttp.dll", doorstop);

    const core = "Libs/MonoMod.Core.dll";
    const current = (await instance.isFile(core)) ? await instance.readBytes(core) : null;
    if (!current) { return; }
    const ours = path.join(a, "MonoMod.Core.dll");
    const oursData = await readFile(ours).catch((): null => null);
    if (oursData && current.equals(oursData)) { return; }
    // Only upgrade BSIPA's exact version (or our earlier patched build).
    if (!new RegExp(manifest.monomodCore.replaces).test(current.toString("latin1"))) {
        options.warn?.(`${core} is not the recognized BSIPA MonoMod.Core 1.3.3; leaving it unchanged`);
        return;
    }
    if (!oursData) {
        throw new BsArm64Error(BsArm64ErrorCode.ARTIFACT_MISSING, `${ours} is missing; the runtime is incomplete`);
    }
    log?.(`BSIPA found: upgrading MonoMod.Core to upstream ${manifest.monomodCore.version}`);
    await instance.swapBsipaFile(core, ours);
}

/** Install without mods after an install with mods: put BSIPA's own files back. */
async function restoreBsipaFiles(instance: BsArm64Instance, log?: (message: string) => void): Promise<void> {
    await forEachSequential(BSIPA_FILES, async rel => {
        if (await instance.restore(rel)) {
            log?.(`no mods: restoring BSIPA's ${rel}`);
        }
    });
}

/**
 * What BSManager needs to show the instance's native ARM64 state and to launch it. Only reads.
 * Without a runtime (manifest or runtimeDir), the fields that compare against it are null/false.
 */
export async function getBsArm64Status(
    instancePath: string,
    options: Pick<BsArm64Environment, "protonPath" | "compatDataPath"> & { runtimeDir?: string; manifest?: RuntimeManifest },
): Promise<BsArm64Status> {
    const instance = await openBsArm64Instance(instancePath);
    const manifest = options.manifest ?? (options.runtimeDir ? await readRuntimeManifest(options.runtimeDir) : null);
    const engine = await instance.engineVersion();
    const runtimeProton = await prefixRuntimeProton(options.compatDataPath);
    const installed = await instance.isInstalled();
    const build = await protonBuild(options.protonPath);
    return {
        version: manifest?.version ?? null,
        gameVersion: await instance.gameVersion(),
        engine,
        engineSupported: !!manifest && engine === manifest.unity.version,
        bsipa: await instance.hasBsipa(),
        installed,
        mods: installed && await instance.modsEnabled(),
        installedProton: await instance.readState("proton-version"),
        protonBuild: build,
        protonArm64: await isArm64Proton(options.protonPath),
        protonTested: !!manifest && isProtonTested(build, manifest.protonVersions),
        prefixExists: await prefixExists(options.compatDataPath),
        runtimeProton,
        ready: installed && runtimeProton === build,
    };
}
