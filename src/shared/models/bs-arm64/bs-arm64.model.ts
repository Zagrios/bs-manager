/**
 * Native ARM64 build of Beat Saber for ARM64 Proton (e.g. the Steam Frame).
 * BSManager builds the runtime itself (externals/bs-arm64) and publishes it as GitHub releases of
 * its own repository, tagged bs-arm64-v<version>. It only installs the releases listed in its
 * catalog, assets/jsons/bs-arm64-releases.json, and checks the release's tarball against the
 * SHA-256 pinned there before unpacking it. The tarball's runtime.json pins the Unity files
 * BSManager downloads from Unity; they are checked before they are used, also from the cache.
 * Nothing from the release is run: BSManager installs it.
 */

export const BS_ARM64_REPOSITORY = "Zagrios/bs-manager";

// Where the runtime's source and build are, for the Launch tab's link
export const BS_ARM64_SOURCE_URL = `https://github.com/${BS_ARM64_REPOSITORY}/tree/master/externals/bs-arm64`;

// Catalog of reviewed releases, bundled with BSManager and refreshed from this repository like
// bs-versions.json, so a new release or Proton version needs a catalog update, not a BSManager release
export const BS_ARM64_RELEASES_FILE = "bs-arm64-releases.json";
export const BS_ARM64_RELEASES_URL = `https://raw.githubusercontent.com/${BS_ARM64_REPOSITORY}/master/assets/jsons/${BS_ARM64_RELEASES_FILE}`;

export interface BsArm64ReleaseAsset {
    // Release asset to install, e.g. "bs-arm64-0.5.0-proton-11.0-3.tar.gz"
    artifact: string;
    // SHA-256 of the asset (hex), checked before it is unpacked
    sha256: string;
}

/** A release in the catalog: the catalog-entry.json build.sh writes next to the tarball. */
export interface BsArm64Release {
    // Runtime version, e.g. "0.5.0"
    version: string;
    // Release tag in BS_ARM64_REPOSITORY: "bs-arm64-v" + version
    tag: string;
    // Asset to install, by Proton tag ("proton-11.0-3"), each tested on the Steam Frame
    protonVersions: Record<string, BsArm64ReleaseAsset>;
    bsVersions: string[];
    bsipaVersions: string[];
}

export enum BsArm64Unsupported {
    NOT_LINUX_ARM64 = "NOT_LINUX_ARM64",
    // The copy Steam installed and updates: its files must stay as Steam left them
    STEAM_COPY = "STEAM_COPY",
    PROTON_NOT_ARM64 = "PROTON_NOT_ARM64",
    NO_RELEASE = "NO_RELEASE",
    VERSION_NOT_SUPPORTED = "VERSION_NOT_SUPPORTED",
}

// Why mods may not work with the native ARM64 build
export enum BsArm64ModsUnavailable {
    // BSIPA isn't installed and BeatMods has none for this version
    NO_BSIPA = "NO_BSIPA",
    // The BSIPA version isn't one the release was tested with
    BSIPA_NOT_SUPPORTED = "BSIPA_NOT_SUPPORTED",
}

export interface BsArm64Status {
    // Why this instance can't be patched; undefined when it can
    unsupported?: BsArm64Unsupported;
    // Beat Saber versions the release matching the Proton build was tested with
    supportedVersions?: string[];
    // Why mods may not work with the native build; undefined when they should
    modsUnavailable?: BsArm64ModsUnavailable;
    // Installed BSIPA, else the one BeatMods offers for this version
    bsipaVersion?: string;
    installed: boolean;
    // Installed with the ARM64 mod loader fixes (false for instances installed with --no-mods by
    // BSManager versions that offered that)
    mods: boolean;
    // Build of the selected Proton, e.g. "proton-11.0-2c-arm64"
    protonVersion?: string;
    // This version should run natively: the user's choice, else true. With `unsupported` set, it
    // runs as x64 for now.
    native: boolean;
    // The game can be launched without installing again (false after a Proton update, or for an
    // instance installed by a release older than BSManager supports)
    ready: boolean;
    // Release tag the instance was installed from, e.g. "bs-arm64-v0.5.0"
    installedRelease?: string;
}

/** What the install is doing, for a progress label: the runtime and the Unity parts it downloads or unpacks. */
export type BsArm64InstallStep = "runtime-download" | "unity-download" | "unity-extract" | "openxr-download";

export interface BsArm64Progress {
    // Log line of the download or install, for the details view
    log?: string;
    // Progress of the current step, 0-100
    percent?: number;
    step?: BsArm64InstallStep;
}

export enum BsArm64Error {
    NO_MATCHING_RELEASE = "BS_ARM64_NO_MATCHING_RELEASE",
    CHECKSUM_MISMATCH = "BS_ARM64_CHECKSUM_MISMATCH",
    // `data` is the installer's error code (BsArm64InstallerErrorCode), if it reported one
    INSTALLER_FAILED = "BS_ARM64_INSTALLER_FAILED",
}

/**
 * The native ARM64 installer's error codes (BsArm64ErrorCode of main/services/bs-arm64, the same as
 * bs-arm64's errors.py), shown as translated messages.
 */
export enum BsArm64InstallerErrorCode {
    NOT_AN_INSTANCE = "NOT_AN_INSTANCE",
    NOT_INSTALLED = "NOT_INSTALLED",
    UNSUPPORTED_ENGINE = "UNSUPPORTED_ENGINE",
    PROTON_NOT_ARM64 = "PROTON_NOT_ARM64",
    PROTON_UNTESTED = "PROTON_UNTESTED",
    PROTON_CHANGED = "PROTON_CHANGED",
    ARTIFACT_MISSING = "ARTIFACT_MISSING",
    PREFIX_BUSY = "PREFIX_BUSY",
    PREFIX_FAILED = "PREFIX_FAILED",
    DOWNLOAD_FAILED = "DOWNLOAD_FAILED",
}

export function isBsArm64InstallerErrorCode(code: unknown): code is BsArm64InstallerErrorCode {
    return Object.values(BsArm64InstallerErrorCode).includes(code as BsArm64InstallerErrorCode);
}
