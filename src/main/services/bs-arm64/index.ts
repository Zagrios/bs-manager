/**
 * The native ARM64 runtime (externals/bs-arm64): install it into a Beat Saber instance, check it,
 * uninstall it, and plan a native launch. Port of bs-arm64's Python installer
 * (https://github.com/DaVarga/bs-arm64, install/bs_arm64 at 4128ab7, v0.4.1),
 * Copyright (c) 2026 Daniel Varga, MIT License (externals/bs-arm64/LICENSE).
 * What it changes and the install record format: externals/bs-arm64/docs/INSTALL.md.
 *
 *   runtime-manifest   runtime.json of a runtime release, checksums
 *   unity-fetch        Unity's ARM64 player and OpenXR plugin, from Unity's servers, cached
 *   unity-pkg          stream-extract files from Unity's .pkg installers (xar + gzip + cpio)
 *   tgz                .tgz archives: one member, or all files of a runtime release
 *   openxr-patch       make the UWP UnityOpenXR.dll load in a desktop process
 *   bs-arm64-instance  a Beat Saber folder: versions, backup, install record (.bs-arm64/)
 *   bs-arm64-install   install / uninstall / status
 *   bs-arm64-prefix    the Wine prefix: our runtime dir, registry, running programs
 *   proton-build       a Proton build, and the commands that run its wine
 *   bs-arm64-steam     Steam client files: reaper, foveation switch
 *   host-access        the machine Proton and Steam run on (the Flatpak's host): files, processes
 *   bs-arm64-launch    environment and command line that start the game
 *   command-runner, bs-arm64-download   the production CommandRunner, Flatpak HostAccess and Downloader
 *
 * Everything here takes its dependencies (paths, a Downloader, a CommandRunner) as arguments.
 * command-runner and bs-arm64-download use Electron and are not re-exported; import them directly.
 */
export * from "./bs-arm64-error";
export * from "./runtime-manifest";
export * from "./unity-fetch";
export * from "./openxr-patch";
export * from "./bs-arm64-instance";
export * from "./bs-arm64-install";
export * from "./bs-arm64-prefix";
export * from "./proton-build";
export * from "./bs-arm64-steam";
export * from "./bs-arm64-launch";
export * from "./frame-performance-settings";
export * from "./host-access";
