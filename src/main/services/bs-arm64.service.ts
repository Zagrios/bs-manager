import path from "node:path";
import crypto from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "fs-extra";
import log from "electron-log";
import { Observable, lastValueFrom, tap } from "rxjs";
import { BSVersion } from "shared/bs-version.interface";
import {
    BS_ARM64_RELEASES_FILE,
    BS_ARM64_RELEASES_URL,
    BS_ARM64_REPOSITORY,
    BsArm64Error,
    BsArm64InstallerErrorCode,
    BsArm64Release,
    BsArm64ReleaseAsset,
    BsArm64ModsUnavailable,
    BsArm64InstallStep,
    BsArm64Progress,
    BsArm64Status,
    BsArm64Unsupported,
    isBsArm64InstallerErrorCode,
} from "shared/models/bs-arm64/bs-arm64.model";
import { CustomError } from "shared/models/exceptions/custom-error.class";
import { BSLaunchError, BSLaunchEvent, BSLaunchEventData, BSLaunchWarning } from "shared/models/bs-launch";
import { LaunchMod, LaunchMods } from "shared/models/bs-launch/launch-option.interface";
import { errorMessage, tryit } from "shared/helpers/error.helpers";
import { IS_FLATPAK } from "main/constants";
import {
    BsArm64Environment,
    BsArm64Error as BsArm64InstallError,
    BsArm64ErrorCode,
    BsArm64Instance,
    getBsArm64Status,
    installBsArm64Runtime,
    legacyBsArm64CacheDir,
    NativeLaunchPlan,
    planNativeLaunch,
    readRuntimeManifest,
    RuntimeManifest,
    uninstallBsArm64Runtime,
    verifyRuntimeChecksums,
} from "./bs-arm64";
import { flatpakHostAccess, spawnCommandRunner } from "./bs-arm64/command-runner";
import { requestServiceDownloader } from "./bs-arm64/bs-arm64-download";
import { setFramePerformanceSettings } from "./bs-arm64/frame-performance-settings";
import { StaticConfigurationService } from "./static-configuration.service";
import { extractTgz } from "./bs-arm64/tgz";
import { BSLocalVersionService } from "./bs-local-version.service";
import { InstallationLocationService } from "./installation-location.service";
import { LinuxService } from "./linux.service";
import { RequestService } from "./request.service";
import { SteamService } from "./steam.service";
import { UtilsService } from "./utils.service";
import { BsModsManagerService } from "./mods/bs-mods-manager.service";

// The install record of the native runtime in the instance (see externals/bs-arm64/docs/INSTALL.md),
// there while anything of the native build is. Uninstalling removes it.
const STATE_DIR = ".bs-arm64";
// Written by BSManager into the record: the catalog release the instance was installed from
const RELEASE_FILE = path.join(STATE_DIR, "bsm-release.json");

// The user's choice for the instance, native or x64: {"native": boolean}. Outside .bs-arm64/, so
// uninstalling (e.g. as a fallback after a Proton update) keeps it.
const CHOICE_FILE = ".bsm-arm64.json";

// Present when BSIPA is installed (as BsModsManagerService checks)
const BSIPA_INJECTOR = path.join("Beat Saber_Data", "Managed", "IPA.Injector.dll");

// Set by planNativeLaunch from BSManager's environment, which in the Flatpak is the sandbox's:
// the game on the host gets the host session's own, as an x64 launch does
const SANDBOX_ONLY_LAUNCH_ENV = ["DISPLAY", "XDG_RUNTIME_DIR"];

/** The catalog release an instance was installed from, and where its runtime is unpacked. */
type InstalledRelease = { tag: string; dir: string };

/** An unpacked, verified runtime release in the cache. */
type PreparedRuntime = InstalledRelease & { manifest: RuntimeManifest };

/** What the instance's install record says. */
type InstanceState = { installed: boolean; mods: boolean; ready: boolean };

/** A catalog release and its asset for the selected Proton build. */
export type BsArm64ReleaseMatch = { release: BsArm64Release; asset: BsArm64ReleaseAsset };

// The catalog changes rarely; the status is asked for on every version view
const CATALOG_TTL_MS = 10 * 60 * 1000;
const CATALOG_TIMEOUT_MS = 15_000;

/**
 * An error of the native runtime install (BsArm64Error of main/services/bs-arm64, with its code) or
 * of anything else, as the CustomError the Launch tab shows: INSTALLER_FAILED with the code as data,
 * which selects the translated message. CustomErrors (no release, checksum) pass unchanged.
 */
export function toBsArm64CustomError(error: unknown): CustomError {
    if (error instanceof CustomError) {
        return error;
    }
    if (error instanceof BsArm64InstallError) {
        // The same codes, as the renderer knows them
        const { code }: { code: unknown } = error;
        return new CustomError(error.message, BsArm64Error.INSTALLER_FAILED, isBsArm64InstallerErrorCode(code) ? code : undefined);
    }
    return new CustomError(errorMessage(error), BsArm64Error.INSTALLER_FAILED);
}

// Developer overrides, to test a runtime before it is released: a catalog (file path or URL)
// instead of BSManager's, and the GitHub repository (owner/repo) its tags are downloaded from.
// The catalog's SHA-256 pins still apply.
export const BS_ARM64_CATALOG_ENV = "BSM_BS_ARM64_CATALOG";
export const BS_ARM64_REPOSITORY_ENV = "BSM_BS_ARM64_REPOSITORY";

// Strict, because versions, tags and artifact names end up in download URLs and cache paths
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$/;
const ARTIFACT_NAME = /^bs-arm64-[\w.-]+\.tar\.gz$/;
const PROTON_TAG = /^[\w.-]+$/;
const SHA256 = /^[0-9a-f]{64}$/;
const REPOSITORY = /^[A-Za-z0-9-]+\/[\w.-]+$/;

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every(v => typeof v === "string");
}

function isReleaseAsset(value: unknown, version: string): value is BsArm64ReleaseAsset {
    const asset = value as BsArm64ReleaseAsset;
    return typeof asset?.artifact === "string" && ARTIFACT_NAME.test(asset.artifact) && !asset.artifact.includes("..")
        // build.sh names it bs-arm64-<version>-<Proton tag>.tar.gz
        && asset.artifact.startsWith(`bs-arm64-${version}-`)
        && typeof asset.sha256 === "string" && SHA256.test(asset.sha256);
}

function isRelease(value: unknown): value is BsArm64Release {
    const release = value as BsArm64Release;
    return typeof release?.version === "string" && VERSION.test(release.version)
        && release.tag === `bs-arm64-v${release.version}`
        && isStringArray(release.bsVersions) && isStringArray(release.bsipaVersions)
        && !!release.protonVersions && typeof release.protonVersions === "object" && !Array.isArray(release.protonVersions)
        && Object.entries(release.protonVersions).every(([tag, asset]) => PROTON_TAG.test(tag) && isReleaseAsset(asset, release.version));
}

/** An owner/repo that can only name a GitHub repository. */
export function isGitHubRepository(value: unknown): value is string {
    return typeof value === "string" && REPOSITORY.test(value) && !value.includes("..");
}

/** A valid bs-arm64-releases.json: releases newest first. */
export function isBsArm64Catalog(value: unknown): value is BsArm64Release[] {
    return Array.isArray(value) && value.every(isRelease);
}

// Proton's version file says e.g. "proton-11.0-2c-arm64" for the tag "proton-11.0-2c". Exactly
// that: "proton-11.0-3-beta-arm64" is another build than the tag "proton-11.0-3"
function isBuildOfProtonTag(protonBuild: string, protonTag: string): boolean {
    return protonBuild === protonTag || protonBuild === `${protonTag}-arm64`;
}

/** The newest catalog release that has an asset for the given Proton build. */
export function findBsArm64Release(catalog: BsArm64Release[], protonBuild: string | undefined): BsArm64ReleaseMatch | undefined {
    if (!protonBuild) {
        return undefined;
    }
    for (const release of catalog) {
        const asset = Object.entries(release.protonVersions).find(([protonTag]) => isBuildOfProtonTag(protonBuild, protonTag))?.[1];
        if (asset) {
            return { release, asset };
        }
    }
    return undefined;
}

/** Where a catalog asset is downloaded from: a release of BSManager's repository (or the developer override's). */
export function bsArm64DownloadUrl({ release, asset }: BsArm64ReleaseMatch, repository = BS_ARM64_REPOSITORY): string {
    return `https://github.com/${repository}/releases/download/${release.tag}/${asset.artifact}`;
}

/** Why mod support can't be installed: no BSIPA, or one the release wasn't tested with. */
export function bsArm64ModsUnavailable(release: BsArm64Release, bsipaVersion: string | undefined): BsArm64ModsUnavailable | undefined {
    if (!bsipaVersion) {
        return BsArm64ModsUnavailable.NO_BSIPA;
    }
    return release.bsipaVersions.includes(bsipaVersion) ? undefined : BsArm64ModsUnavailable.BSIPA_NOT_SUPPORTED;
}

/**
 * The Proton to select on ARM64: one a catalog release supports, else a stable one over
 * Experimental, else the first. Undefined if there's none.
 */
export function pickArm64ProtonFolder(candidates: { folder: string; build?: string }[], catalog: BsArm64Release[]): string | undefined {
    const supported = candidates.find(c => findBsArm64Release(catalog, c.build));
    const stable = candidates.find(c => !/experimental/i.test(path.basename(c.folder)));
    return (supported ?? stable ?? candidates[0])?.folder;
}

/**
 * Installs the native ARM64 runtime (externals/bs-arm64) into Beat Saber instances, with
 * BSManager's own installer (main/services/bs-arm64). The catalog release matching the selected
 * Proton build is downloaded from BSManager's releases, checked against its pinned SHA-256,
 * unpacked into BSManager's cache and checked against its SHA256SUMS; nothing from it is run.
 */
// Static config key: BSManager turned off the two Frame performance settings
const FRAME_SETTINGS_APPLIED_KEY = "bs-arm64-frame-settings-applied";

export class BsArm64Service {
    private static instance: BsArm64Service;

    public static getInstance(): BsArm64Service {
        if (!BsArm64Service.instance) {
            BsArm64Service.instance = new BsArm64Service();
        }
        return BsArm64Service.instance;
    }

    private readonly linux = LinuxService.getInstance();
    private readonly localVersions = BSLocalVersionService.getInstance();
    private readonly installLocation = InstallationLocationService.getInstance();
    private readonly request = RequestService.getInstance();
    private readonly utils = UtilsService.getInstance();
    private readonly staticConfig = StaticConfigurationService.getInstance();
    private readonly env: NodeJS.ProcessEnv = process.env;
    private readonly flatpak = IS_FLATPAK;
    // In the Flatpak: the host, where Proton runs (processes, Steam's files); else undefined, this machine
    private readonly host = this.flatpak ? flatpakHostAccess() : undefined;

    // Installs and uninstalls, one at a time: the panel, a launch and a BSIPA install can each start
    // one, and they share the release cache, the prefix and the instance's backups
    private changes: Promise<unknown> = Promise.resolve();
    // fresh: from this repository (or the developer override) right now, not a saved or bundled copy
    private catalog?: { releases: BsArm64Release[]; time: number; fresh: boolean };

    private constructor() {}

    public async getStatus(version: BSVersion): Promise<BsArm64Status> {
        const versionPath = await this.localVersions.getInstalledVersionPath(version);
        const release = await this.readInstalledRelease(versionPath);
        const state = await this.instanceState(versionPath);
        const status: BsArm64Status = {
            installed: state.installed,
            mods: state.mods,
            ready: state.ready,
            native: await this.wantsNative(versionPath),
            protonVersion: this.linux.getProtonBuild(),
            installedRelease: release?.tag,
        };

        const availability = await this.getAvailability(version);
        status.unsupported = availability.unsupported;
        status.supportedVersions = availability.match?.release.bsVersions;
        if (!availability.unsupported) {
            status.bsipaVersion = await BsModsManagerService.getInstance().getBsipaVersion(version).catch((): undefined => undefined);
            status.modsUnavailable = bsArm64ModsUnavailable(availability.match.release, status.bsipaVersion);
        }
        return status;
    }

    /** Whether the native build can be installed into this version now, and the release to use. */
    private async getAvailability(version: BSVersion): Promise<{ unsupported?: BsArm64Unsupported; match?: BsArm64ReleaseMatch }> {
        if (!this.isLinuxArm64()) {
            return { unsupported: BsArm64Unsupported.NOT_LINUX_ARM64 };
        }
        // Steam updates its copy in place and launches it with its own prefix, where the runtime
        // isn't installed; and a restore after an update would put old game files back
        if (version.steam) {
            return { unsupported: BsArm64Unsupported.STEAM_COPY };
        }
        if (!tryit(() => this.linux.isArm64Wine()).result) {
            return { unsupported: BsArm64Unsupported.PROTON_NOT_ARM64 };
        }
        const match = findBsArm64Release(await this.getCatalog(), this.linux.getProtonBuild());
        if (!match) {
            return { unsupported: BsArm64Unsupported.NO_RELEASE };
        }
        if (!match.release.bsVersions.includes(version.BSVersion)) {
            return { unsupported: BsArm64Unsupported.VERSION_NOT_SUPPORTED, match };
        }
        return { match };
    }

    /**
     * On ARM64 Linux without a valid Proton folder: finds the ARM64 Protons in the Steam libraries
     * and selects the best one (pickArm64ProtonFolder), so the user doesn't have to.
     */
    public async autoSelectProtonFolder(): Promise<{ folder?: string; arm64: boolean }> {
        if (!this.isLinuxArm64()) {
            return { arm64: false };
        }
        if (this.linux.verifyProtonPath()) {
            return { arm64: true };
        }
        const libraries = await SteamService.getInstance().getLibraryFolders().catch((): string[] => []);
        const folder = pickArm64ProtonFolder(await this.linux.findArm64ProtonFolders(libraries), await this.getCatalog());
        if (!folder || !(await this.linux.setProtonFolder(folder))) {
            return { arm64: true };
        }
        log.info("Selected the ARM64 Proton", folder);
        return { folder, arm64: true };
    }

    /** Beat Saber versions that can run natively with the selected Proton; empty off ARM64 Linux. */
    public async getNativeVersions(): Promise<string[]> {
        if (!this.isLinuxArm64() || !tryit(() => this.linux.isArm64Wine()).result) {
            return [];
        }
        return findBsArm64Release(await this.getCatalog(), this.linux.getProtonBuild())?.release.bsVersions ?? [];
    }

    private isLinuxArm64(): boolean {
        return process.platform === "linux" && process.arch === "arm64";
    }

    /**
     * Installs the native ARM64 build, always with the ARM64 mod loader fixes: the installer applies
     * them only when BSIPA is installed, and BSManager runs it again after every BSIPA install.
     * Errors are CustomErrors (toBsArm64CustomError).
     */
    public install(version: BSVersion): Observable<BsArm64Progress> {
        return new Observable<BsArm64Progress>(obs => {
            const progress = (p: BsArm64Progress) => obs.next(p);
            this.oneAtATime(async () => {
                await this.removeCacheLeftovers();
                const versionPath = await this.localVersions.getInstalledVersionPath(version);
                const runtime = await this.prepareRuntime(progress);
                await installBsArm64Runtime(versionPath, {
                    ...await this.environment(),
                    runtimeDir: runtime.dir,
                    manifest: runtime.manifest,
                    mods: true,
                    cacheDir: this.cacheDir(),
                    // What bs-arm64.sh downloaded from Unity, if it ran on this device before
                    reuseCacheDirs: [legacyBsArm64CacheDir()],
                    download: requestServiceDownloader(this.request),
                    run: spawnCommandRunner(),
                    log: message => this.log(progress, message),
                    warn: message => this.log(progress, `warning: ${message}`),
                    onProgress: this.downloadProgress(progress),
                });
                await fs.writeJson(path.join(versionPath, RELEASE_FILE), { tag: runtime.tag, dir: runtime.dir } satisfies InstalledRelease);
                await this.setWantsNative(versionPath, true);
            }).then(() => obs.complete(), err => obs.error(toBsArm64CustomError(err)));
        });
    }

    /**
     * Puts the x64 files back. Unless `keepChoice`, also remembers that the user wants this version
     * to run as x64; a fallback keeps the choice, so the version goes native again when it can.
     * Needs nothing from the release, so it works offline.
     */
    public uninstall(version: BSVersion, { keepChoice = false } = {}): Observable<BsArm64Progress> {
        return new Observable<BsArm64Progress>(obs => {
            const progress = (p: BsArm64Progress) => obs.next(p);
            this.oneAtATime(async () => {
                const versionPath = await this.localVersions.getInstalledVersionPath(version);
                if (!keepChoice) {
                    await this.setWantsNative(versionPath, false);
                }
                // Also undoes an install that didn't finish
                if (!(await new BsArm64Instance(versionPath).hasRecord())) {
                    this.log(progress, "the native ARM64 build isn't installed, nothing to restore");
                    return;
                }
                await uninstallBsArm64Runtime(versionPath, {
                    compatDataPath: this.linux.getCompatDataPath(),
                    host: this.host,
                    log: message => this.log(progress, message),
                });
            }).then(() => obs.complete(), err => obs.error(toBsArm64CustomError(err)));
        });
    }

    /**
     * Installing or updating BSIPA puts its x64 winhttp.dll and MonoMod.Core.dll back.
     * Install again so the instance gets the ARM64 ones.
     */
    public async reapplyAfterBsipaChange(version: BSVersion): Promise<void> {
        const versionPath = await this.localVersions.getInstalledVersionPath(version);
        if (!(await this.instanceState(versionPath)).installed) {
            return;
        }
        log.info("BSIPA changed in a native ARM64 instance, re-applying the ARM64 mod loader fixes");
        await lastValueFrom(this.install(version), { defaultValue: undefined });
    }

    /**
     * Gets a version ready to launch and returns how to start it natively, or undefined to start
     * the x64 build. Never asks the user to do anything:
     *  - native wanted (the default) and possible: installs (first launch), repairs (Proton updated)
     *    or updates (newer catalog release) the native build first, reporting BS_ARM64_PREPARING
     *  - native wanted but not possible now (no release for this Proton yet, ...) or the install
     *    failed: puts the x64 files back and reports BS_ARM64_FALLBACK. The choice is kept, so the
     *    next launch after the catalog supports this Proton is native again.
     *  - native not wanted: makes sure the x64 files are in place
     * Foveated rendering follows Beat Saber's Foveated Rendering switch in Steam.
     */
    public async prepareLaunch(
        version: BSVersion,
        versionPath: string,
        launchMods: LaunchMod[],
        onEvent: (event: BSLaunchEventData) => void,
    ): Promise<NativeLaunchPlan | undefined> {
        if (!this.isLinuxArm64()) {
            return undefined;
        }
        // For the native and the x64 build alike: both read the game's settings from the prefix
        await this.applyFramePerformanceSettings(launchMods.includes(LaunchMods.FRAME_PERFORMANCE_SETTINGS))
            .catch(error => log.warn("Could not set the Steam Frame performance settings", error));

        if (!(await this.wantsNative(versionPath))) {
            await this.restoreX64(version, versionPath);
            return undefined;
        }

        const { unsupported, match } = await this.getAvailability(version);
        const catalogMayBeOutdated = unsupported === BsArm64Unsupported.NO_RELEASE || unsupported === BsArm64Unsupported.VERSION_NOT_SUPPORTED;
        if (catalogMayBeOutdated && !this.catalog?.fresh && (await this.instanceState(versionPath)).ready) {
            // Offline (or GitHub unreachable): the catalog may just not know the installed release.
            // A working native build stays as it is rather than being removed until the next launch.
            log.info(`Native ARM64 build not in the offline catalog (${unsupported}), launching the installed one`);
            return this.planInstalledLaunch(version, versionPath, onEvent);
        }
        if (unsupported) {
            log.info(`Native ARM64 build not available (${unsupported}), launching the x64 build`);
            if (await this.hasInstallRecord(versionPath)) {
                await this.fallBackToX64(version, versionPath, unsupported, onEvent);
            }
            return undefined;
        }

        if (!(await this.isUpToDate(versionPath, match))) {
            onEvent({ type: BSLaunchEvent.BS_ARM64_PREPARING });
            try {
                // Downloads can take a while on the first launch: report their progress
                await lastValueFrom(this.install(version).pipe(tap(p => {
                    if (p.step && p.percent !== undefined) {
                        onEvent({ type: BSLaunchEvent.BS_ARM64_PROGRESS, data: { step: p.step, percent: p.percent } });
                    }
                })), { defaultValue: undefined });
            } catch (error) {
                log.error("Could not install the native ARM64 build, launching the x64 build", error);
                await this.fallBackToX64(version, versionPath, (error as CustomError)?.data ?? (error as Error)?.message, onEvent);
                return undefined;
            }
        }

        return this.planInstalledLaunch(version, versionPath, onEvent);
    }

    private async planInstalledLaunch(version: BSVersion, versionPath: string, onEvent: (event: BSLaunchEventData) => void): Promise<NativeLaunchPlan | undefined> {
        try {
            return await this.planLaunch(versionPath);
        } catch (error) {
            log.error("Could not plan the native ARM64 launch, launching the x64 build", error);
            await this.fallBackToX64(version, versionPath, toBsArm64CustomError(error).data ?? (error as Error)?.message, onEvent);
            return undefined;
        }
    }

    /**
     * FRAME_PERFORMANCE_SETTINGS launch mod: turns off Adaptive SFX and Screen Distortion in the
     * game's settings before each launch. After the launch mod is turned off, puts them back to the
     * game's defaults once; settings BSManager never changed are left alone.
     */
    private async applyFramePerformanceSettings(enabled: boolean): Promise<void> {
        const applied = this.staticConfig.has(FRAME_SETTINGS_APPLIED_KEY) && this.staticConfig.get(FRAME_SETTINGS_APPLIED_KEY) === true;
        if (!enabled && !applied) {
            return;
        }
        const { compatDataPath } = await this.environment();
        const result = await setFramePerformanceSettings(compatDataPath, enabled);
        log.info(enabled ? "Turned off Adaptive SFX and Screen Distortion" : "Put Adaptive SFX and Screen Distortion back to the game's defaults", result);
        if (enabled) {
            await this.staticConfig.set(FRAME_SETTINGS_APPLIED_KEY, true);
        } else {
            this.staticConfig.delete(FRAME_SETTINGS_APPLIED_KEY);
        }
    }

    /** The command and environment that start the installed native build. */
    private async planLaunch(versionPath: string): Promise<NativeLaunchPlan> {
        const { protonPath, compatDataPath, steamRoot } = await this.environment();
        const plan = await planNativeLaunch({
            instancePath: versionPath,
            protonPath,
            compatDataPath,
            steamRoot,
            mods: true,
            baseEnv: this.env,
            steamFiles: this.host,
        });
        if (this.flatpak) {
            SANDBOX_ONLY_LAUNCH_ENV.forEach(key => delete plan.env[key]);
        }
        return plan;
    }

    /** Installed from the catalog's current release, set up for the selected Proton, with the mod fixes if BSIPA is there. */
    private async isUpToDate(versionPath: string, match: BsArm64ReleaseMatch): Promise<boolean> {
        const installed = await this.readInstalledRelease(versionPath);
        if (installed?.tag !== match.release.tag) {
            return false;
        }
        const state = await this.instanceState(versionPath);
        if (!state.installed || !state.ready) {
            return false;
        }
        // Installed without the mod fixes by an older BSManager, and BSIPA is there now
        return state.mods || !(await fs.pathExists(path.join(versionPath, BSIPA_INJECTOR)));
    }

    /** Starts this launch as x64 while the native build can't run; the user's choice stays native. */
    private async fallBackToX64(version: BSVersion, versionPath: string, reason: unknown, onEvent: (event: BSLaunchEventData) => void): Promise<void> {
        onEvent({ type: BSLaunchWarning.BS_ARM64_FALLBACK, data: reason });
        await this.restoreX64(version, versionPath);
    }

    /** Uninstalls the native build, so the x64 files are back. Nothing to do if it isn't installed. */
    private async restoreX64(version: BSVersion, versionPath: string): Promise<void> {
        if (!(await this.hasInstallRecord(versionPath))) {
            return;
        }
        try {
            await lastValueFrom(this.uninstall(version, { keepChoice: true }), { defaultValue: undefined });
        } catch (error) {
            throw CustomError.fromError(error as Error, BSLaunchError.BS_ARM64_RESTORE_FAILED);
        }
    }

    /**
     * Removes what an install interrupted by a crash or a closed BSManager left in the cache: partial
     * downloads (*.part, up to ~500 MB) and staging folders (*.tmp). Only called from oneAtATime,
     * so no install is using them.
     */
    private async removeCacheLeftovers(): Promise<void> {
        const dirs = [this.cacheDir(), path.join(this.cacheDir(), "downloads")];
        const leftovers = await Promise.all(dirs.map(async dir => {
            const names = await fs.readdir(dir).catch((): string[] => []);
            return names.filter(name => /\.(part|tmp)$/.test(name)).map(name => path.join(dir, name));
        }));
        await Promise.all(leftovers.flat().map(file => fs.remove(file).catch(error => log.warn("Could not remove", file, error))));
    }

    /** Runs `change` once every install and uninstall started before it has ended. */
    private oneAtATime<T>(change: () => Promise<T>): Promise<T> {
        const result = this.changes.then(change, change);
        this.changes = result.catch((): void => undefined);
        return result;
    }

    private hasInstallRecord(versionPath: string): Promise<boolean> {
        return fs.pathExists(path.join(versionPath, STATE_DIR));
    }

    /** The install record's view of the instance; all false if it can't be read. */
    private async instanceState(versionPath: string): Promise<InstanceState> {
        const notInstalled: InstanceState = { installed: false, mods: false, ready: false };
        try {
            // Cheap first: most instances (and every one off ARM64 Linux) have no install record
            const instance = new BsArm64Instance(versionPath);
            if (!(await instance.isInstalled())) {
                return notInstalled;
            }
            const protonPath = this.linux.getProtonFolder();
            if (!protonPath) {
                // No Proton selected: installed, but not ready to launch
                return { installed: true, mods: await instance.modsEnabled(), ready: false };
            }
            const status = await getBsArm64Status(versionPath, { protonPath, compatDataPath: this.linux.getCompatDataPath() });
            return { installed: status.installed, mods: status.mods, ready: status.ready };
        } catch (error) {
            log.warn("Could not read the native ARM64 install record", versionPath, error);
            return notInstalled;
        }
    }

    // === Choice === //

    /**
     * Whether this version should run natively: the user's choice if they made one, else yes. A
     * supported version then gets the native build on its first launch; others run as x64.
     */
    private async wantsNative(versionPath: string): Promise<boolean> {
        const choice = await fs.readJson(path.join(versionPath, CHOICE_FILE)).catch((): undefined => undefined);
        return typeof choice?.native === "boolean" ? choice.native : true;
    }

    private async setWantsNative(versionPath: string, native: boolean): Promise<void> {
        await fs.writeJson(path.join(versionPath, CHOICE_FILE), { native });
    }

    // === Release === //

    /** Unpacked runtime releases and the Unity downloads: <BSManager cache>/bs-arm64 */
    private cacheDir(): string {
        return path.join(this.installLocation.cachePath(), "bs-arm64");
    }

    /** Where Proton and the prefix are; in the Flatpak, the host for processes and Steam's files. */
    private async environment(): Promise<Pick<BsArm64Environment, "protonPath" | "compatDataPath" | "steamRoot" | "host">> {
        const protonPath = this.linux.getProtonFolder();
        if (!protonPath) {
            throw new BsArm64InstallError(BsArm64ErrorCode.PROTON_NOT_ARM64, "no Proton is selected");
        }
        return {
            protonPath,
            compatDataPath: this.linux.getCompatDataPath(),
            steamRoot: await SteamService.getInstance().getSteamPath(),
            host: this.host,
        };
    }

    private log(progress: (p: BsArm64Progress) => void, message: string): void {
        log.info("bs-arm64:", message);
        progress({ log: message });
    }

    /** Download progress of the Unity packages, as a percentage of the current download. */
    /** Reports a download's progress, once per percent: each report is an IPC message during a launch. */
    private downloadProgress(progress: (p: BsArm64Progress) => void): (step: BsArm64InstallStep, done: number, total: number) => void {
        let last: string | undefined;
        return (step, done, total) => {
            if (!total) { return; }
            const percent = Math.min(100, Math.round((done / total) * 100));
            const key = `${step}:${percent}`;
            if (key !== last) {
                last = key;
                progress({ step, percent });
            }
        };
    }

    /**
     * The release catalog: the one in this repository, else (offline, or the remote one is
     * invalid) the last one fetched, saved in the cache, else the copy bundled with BSManager.
     * With BSM_BS_ARM64_CATALOG set, only that one. Cached for a while.
     */
    private async getCatalog({ refresh = false } = {}): Promise<BsArm64Release[]> {
        const cached = this.catalog;
        if (!refresh && cached && Date.now() - cached.time < CATALOG_TTL_MS) {
            return cached.releases;
        }

        const override = this.env[BS_ARM64_CATALOG_ENV];
        if (override) {
            const releases = await this.getOverrideCatalog(override);
            this.catalog = { releases, time: Date.now(), fresh: releases.length > 0 };
            return releases;
        }
        const remote = await this.getCatalogFrom(BS_ARM64_RELEASES_URL).catch((error): undefined => {
            log.warn("Could not get the remote bs-arm64 release catalog, using the last saved or the bundled one", error);
            return undefined;
        });
        if (remote) {
            await fs.outputJson(this.savedCatalogPath(), remote).catch(error => log.warn("Could not save the bs-arm64 release catalog", error));
        }
        const releases = remote ?? await this.getSavedCatalog() ?? await this.getBundledCatalog();
        this.catalog = { releases, time: Date.now(), fresh: !!remote };
        return releases;
    }

    /** The last remote catalog fetched, for offline launches. */
    private savedCatalogPath(): string {
        return path.join(this.cacheDir(), BS_ARM64_RELEASES_FILE);
    }

    private async getSavedCatalog(): Promise<BsArm64Release[] | undefined> {
        const data: unknown = await fs.readJson(this.savedCatalogPath()).catch((): undefined => undefined);
        return isBsArm64Catalog(data) ? data : undefined;
    }

    /** A catalog from a URL or file; throws if it can't be read or isn't valid. */
    private async getCatalogFrom(source: string): Promise<BsArm64Release[]> {
        if (!/^https?:\/\//i.test(source)) {
            const data: unknown = await fs.readJson(source);
            if (!isBsArm64Catalog(data)) {
                throw new Error(`Invalid bs-arm64 catalog ${source}`);
            }
            return data;
        }
        const abort = new AbortController();
        const timeout = setTimeout(() => abort.abort(), CATALOG_TIMEOUT_MS);
        try {
            const { data } = await this.request.getJSON<unknown>(source, { signal: abort.signal, retryLimit: 0 });
            if (!isBsArm64Catalog(data)) {
                throw new Error(`Invalid bs-arm64 catalog ${source}`);
            }
            return data;
        } finally {
            clearTimeout(timeout);
        }
    }

    /** The developer's catalog. No fallback: installing from another catalog than the one being tested would mislead. */
    private async getOverrideCatalog(source: string): Promise<BsArm64Release[]> {
        log.warn(`${BS_ARM64_CATALOG_ENV} is set: using the native ARM64 runtime catalog ${source} (for development only)`);
        return this.getCatalogFrom(source).catch((error): BsArm64Release[] => {
            log.error(`Could not use ${BS_ARM64_CATALOG_ENV}=${source}, no native ARM64 runtime is available`, error);
            return [];
        });
    }

    /** Where the runtime tarballs are downloaded from: BSManager's repository, unless BSM_BS_ARM64_REPOSITORY names another. */
    private downloadRepository(): string {
        const override = this.env[BS_ARM64_REPOSITORY_ENV];
        if (!override) {
            return BS_ARM64_REPOSITORY;
        }
        if (!isGitHubRepository(override)) {
            throw new CustomError(`${BS_ARM64_REPOSITORY_ENV}=${override} is not an owner/repo`, BsArm64Error.INSTALLER_FAILED);
        }
        log.warn(`${BS_ARM64_REPOSITORY_ENV} is set: downloading the native ARM64 runtime from ${override} (for development only)`);
        return override;
    }

    private async getBundledCatalog(): Promise<BsArm64Release[]> {
        const data: unknown = await fs.readJson(path.join(this.utils.getAssestsJsonsPath(), BS_ARM64_RELEASES_FILE)).catch((error): undefined => {
            log.error("Could not read the bundled bs-arm64 release catalog", error);
            return undefined;
        });
        if (!isBsArm64Catalog(data)) {
            log.error(`Ignoring an invalid bundled ${BS_ARM64_RELEASES_FILE}`);
            return [];
        }
        return data;
    }

    /**
     * Newest catalog release for the selected Proton build, unpacked in the cache: downloaded from
     * BSManager's releases, checked against the SHA-256 pinned in the catalog before it is
     * unpacked, then against its own SHA256SUMS. An intact earlier download is used as it is.
     */
    private async prepareRuntime(progress: (p: BsArm64Progress) => void): Promise<PreparedRuntime> {
        const protonBuild = this.linux.getProtonBuild();
        const match = findBsArm64Release(await this.getCatalog({ refresh: true }), protonBuild);
        if (!match) {
            throw new CustomError(`No bs-arm64 release for ${protonBuild}`, BsArm64Error.NO_MATCHING_RELEASE, protonBuild);
        }

        const { release, asset } = match;
        // build.sh packs the runtime into one directory named like the tarball
        const name = asset.artifact.slice(0, -".tar.gz".length);
        const dir = path.join(this.cacheDir(), name);
        const cached = await this.readUnpackedRuntime(dir, release);
        if (cached) {
            this.log(progress, `Using ${name}`);
            return { tag: release.tag, dir, manifest: cached };
        }

        await fs.ensureDir(this.cacheDir());
        const url = bsArm64DownloadUrl(match, this.downloadRepository());
        const tarball = path.join(this.cacheDir(), `${asset.artifact}.${crypto.randomUUID()}.part`);
        const staging = path.join(this.cacheDir(), `${name}.${crypto.randomUUID()}.tmp`);
        try {
            this.log(progress, `Downloading ${url}`);
            const onProgress = this.downloadProgress(progress);
            await requestServiceDownloader(this.request)(url, tarball, (done, total) => onProgress("runtime-download", done, total)).catch(error => {
                throw new CustomError(`Downloading ${url} failed: ${(error as Error)?.message ?? error}`,
                    BsArm64Error.INSTALLER_FAILED, BsArm64InstallerErrorCode.DOWNLOAD_FAILED);
            });

            // Pinned in the catalog: only the reviewed file gets unpacked
            if (await this.sha256(tarball) !== asset.sha256) {
                throw new CustomError(`Checksum mismatch for ${asset.artifact}`, BsArm64Error.CHECKSUM_MISMATCH);
            }
            this.log(progress, "Checksum OK");

            this.log(progress, `Unpacking into ${dir}`);
            await extractTgz(createReadStream(tarball), staging).catch(error => {
                throw incompleteRuntime(`${asset.artifact}: ${(error as Error).message}`);
            });
            const top = await fs.readdir(staging);
            if (top.length !== 1 || top[0] !== name) {
                throw incompleteRuntime(`${asset.artifact} does not contain just ${name}/`);
            }
            const manifest = await this.readUnpackedRuntime(path.join(staging, name), release);
            if (!manifest) {
                throw incompleteRuntime(`${asset.artifact}: runtime.json or SHA256SUMS doesn't match its files`);
            }
            await fs.remove(dir);
            await fs.move(path.join(staging, name), dir);
            return { tag: release.tag, dir, manifest };
        } finally {
            await fs.remove(tarball);
            await fs.remove(staging);
        }
    }

    /** runtime.json of an unpacked release, if it is this release and every file matches SHA256SUMS; else null. */
    private async readUnpackedRuntime(dir: string, release: BsArm64Release): Promise<RuntimeManifest | null> {
        try {
            const manifest = await readRuntimeManifest(dir);
            const bad = await verifyRuntimeChecksums(dir);
            if (manifest.version !== release.version || bad.length) {
                log.warn(`Native ARM64 runtime in ${dir} is not ${release.tag} or was changed`, bad);
                return null;
            }
            return manifest;
        } catch {
            return null; // not there (yet), or no runtime.json / SHA256SUMS
        }
    }

    private sha256(file: string): Promise<string> {
        return new Promise((resolve, reject) => {
            const hash = crypto.createHash("sha256");
            createReadStream(file)
                .on("data", chunk => hash.update(chunk))
                .on("error", reject)
                .on("end", () => resolve(hash.digest("hex")));
        });
    }

    // === State === //

    private readInstalledRelease(versionPath: string): Promise<InstalledRelease | undefined> {
        return fs.readJson(path.join(versionPath, RELEASE_FILE)).catch((): undefined => undefined);
    }
}

function incompleteRuntime(message: string): CustomError {
    return new CustomError(message, BsArm64Error.INSTALLER_FAILED, BsArm64InstallerErrorCode.ARTIFACT_MISSING);
}
