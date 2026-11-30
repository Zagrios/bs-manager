# Installing and launching

BSManager installs a runtime release (the tarball `build.sh package` makes, unpacked) into a Beat
Saber instance and starts the game natively. The code is in
[`src/main/services/bs-arm64`](../../../src/main/services/bs-arm64), a TypeScript port of bs-arm64's
Python installer (`install/bs_arm64` up to bs-arm64 0.4.1). Nothing from the release runs on the host.

| Module | Does |
|---|---|
| [`runtime-manifest.ts`](../../../src/main/services/bs-arm64/runtime-manifest.ts) | reads `runtime.json`, checks `SHA256SUMS` |
| [`unity-fetch.ts`](../../../src/main/services/bs-arm64/unity-fetch.ts) | downloads Unity's ARM64 player and OpenXR plugin into the cache |
| [`unity-pkg.ts`](../../../src/main/services/bs-arm64/unity-pkg.ts), [`tgz.ts`](../../../src/main/services/bs-arm64/tgz.ts) | read the files we need out of Unity's `.pkg` (xar + gzip + cpio) and `.tgz` |
| [`openxr-patch.ts`](../../../src/main/services/bs-arm64/openxr-patch.ts) | makes the UWP `UnityOpenXR.dll` load in a desktop process |
| [`bs-arm64-install.ts`](../../../src/main/services/bs-arm64/bs-arm64-install.ts) | install, uninstall, status |
| [`bs-arm64-instance.ts`](../../../src/main/services/bs-arm64/bs-arm64-instance.ts) | an instance's versions, backups and install record |
| [`bs-arm64-prefix.ts`](../../../src/main/services/bs-arm64/bs-arm64-prefix.ts) | `C:\bs-arm64` and the registry value in the prefix, programs running in it |
| [`bs-arm64-launch.ts`](../../../src/main/services/bs-arm64/bs-arm64-launch.ts), [`bs-arm64-steam.ts`](../../../src/main/services/bs-arm64/bs-arm64-steam.ts) | the command line and environment of a native launch |

## Install

`installBsArm64Runtime` checks everything that can fail before it changes the instance: the game's
Unity engine (from `Beat Saber_Data/globalgamemanagers`) must be `runtime.json`'s `unity.version`,
the Proton build (`<Proton>/version`) must belong to one of its `protonVersions`, the release must
have all its DLLs, and Proton must be ARM64. If the prefix doesn't exist yet, Proton creates it
(`proton run wineboot`). Install waits up to 30 s for Windows programs still running in the prefix
(found through `/proc`) and gives up with `PREFIX_BUSY`.

In the instance (the originals go to `.bs-arm64/backup/`, added files are listed in `.bs-arm64/added`):

| File | Replaced by |
|---|---|
| `Beat Saber.exe` | Unity ARM64 `WindowsPlayer.exe` |
| `UnityPlayer.dll`, `UnityCrashHandler64.exe` | Unity ARM64 |
| `MonoBleedingEdge/EmbedRuntime/mono-2.0-bdwgc.dll` | Unity ARM64 |
| `MonoBleedingEdge/EmbedRuntime/MonoPosixHelper.dll` | runtime (zlib helper) |
| `dxgi.dll`, `d3d11.dll` (new) | runtime (DXVK aarch64) |
| `ucrtbs64.dll`, `vcruntime140.dll`, `msvcp140.dll` | runtime, private Wine ARM64 C++ runtime |
| `openxr_loader.dll` (new, next to the exe) | runtime |
| `Beat Saber_Data/Plugins/ARM64/` (new) | `steam_api64.dll`, `LIV_Bridge.dll` (stub), `UnityOpenXR.dll` (patched), `openxr_loader.dll` |
| `winhttp.dll` (only with mods, if BSIPA is installed) | ARM64 Doorstop |
| `Libs/MonoMod.Core.dll` (only with mods, if it matches `monomodCore.replaces`) | upstream MonoMod.Core 1.3.4 |

Installing without mods leaves BSIPA's files alone, or puts them back if an earlier install with
mods replaced them; such an instance always starts without mods. After BSIPA is (re)installed,
install must run again, because `IPA.exe` puts its x64 `winhttp.dll` back.

In the prefix:

| Item | Purpose |
|---|---|
| `pfx/drive_c/bs-arm64/aarch64-windows/{lsteamclient_a64,wineopenxr_a64}.dll` | Wine builtins, found through `WINEDLLPATH` |
| `pfx/drive_c/bs-arm64/aarch64-unix/*_a64.so` | symlinks to Proton's `lsteamclient.so` / `wineopenxr.so` |
| `pfx/drive_c/bs-arm64/wineopenxr_a64.json` | OpenXR runtime manifest for ARM64 processes |
| `pfx/drive_c/bs-arm64/proton-version` | the Proton build these must match |
| `HKLM\Software\Khronos\OpenXR\1` `ActiveRuntimeARM64` | read by our `openxr_loader.dll` before `ActiveRuntime`; set with the prefix's `wine reg add`, then `wineserver -w` |

x64 instances in the same prefix are unaffected. Uninstall restores the backups (BSIPA's two files
only while BSIPA is still installed), removes the added files and the record, and leaves the prefix
runtime in place.

## The install record

`<instance>/.bs-arm64/` keeps the format bs-arm64 0.3 and 0.4 wrote, so instances installed with
those releases (by hand or by the Steam Frame fork of BSManager) are reinstalled and uninstalled
correctly, with their original backups:

| File | Content |
|---|---|
| `backup/<path>` | the original of every file install replaced; the first backup is kept on reinstall |
| `added` | files install added, one path relative to the instance per line; removed on uninstall |
| `installed` | Beat Saber version at install time, e.g. `1.44.1`; present = installed |
| `mods` | `1` with the BSIPA fixes, `0` without; absent (0.1.0) means `1` |
| `proton-version` | the Proton build the instance was installed with, e.g. `proton-11.0-3-arm64` |

Files an older release added and newer ones don't (`vcruntime140_1.dll` up to 0.2.1) stay in `added`,
so uninstall still removes them.

## Downloads

The Unity player and OpenXR plugin are downloaded on the user's machine (see [LEGAL](LEGAL.md)) into
BSManager's cache, with bs-arm64's layout: `unity-<version>/Variations/win_arm64_player_nondevelopment_mono/`
and `unity-openxr-<version>/UnityOpenXR.dll`. Files that bs-arm64 already extracted into
`~/.cache/bs-arm64` can be reused instead of downloading the ~500 MB package again. The package is
downloaded to a temporary file in the cache, read once, and deleted. A local `.pkg` / `.tgz` or another
URL can replace Unity's (bs-arm64's `--unity-src` / `--openxr-src`).

## Launch

`planNativeLaunch` returns the command line and environment; BSManager's launcher runs them.
It refuses `NOT_INSTALLED`, and `PROTON_CHANGED` when the prefix runtime was set up for another
Proton build than the selected one (install again). The command is
`reaper SteamLaunch AppId=620980 -- <Proton>/proton run "<instance>/Beat Saber.exe" <game arguments>`
in the instance folder, as Steam starts games: Steam's `reaper` tells Steam a VR game is running, or
the Frame's non-VR frame limiter applies. On top of the inherited environment it sets:

- `SteamAppId`, `SteamGameId`, `SteamOverlayGameId`, `STEAM_COMPAT_APP_ID` = 620980, `SteamEnv=1`,
  `STEAM_COMPAT_DATA_PATH`, `STEAM_COMPAT_INSTALL_PATH`, `STEAM_COMPAT_CLIENT_INSTALL_PATH`
- `WINEDLLPATH=<prefix>/pfx/drive_c/bs-arm64`
- `WINEDLLOVERRIDES=winhttp=n,b` with mods (BSIPA's Doorstop), `winhttp=b` without
- `DISPLAY=:0` and `XDG_RUNTIME_DIR=/run/user/<uid>` when unset
- `RPO_DEBUG=enable` (an inherited value is kept) and `VK_INSTANCE_LAYERS=VK_LAYER_VALVE_rpo`: Valve's
  Renderpass Optimizer, which Steam turns on for Beat Saber on the Steam Frame
- with foveated rendering (Beat Saber's Foveated Rendering switch in Steam's `localconfig.vdf`, unless
  the request says otherwise): `FDM_DEBUG=enable,lo` (an inherited value such as `enable,hi` is kept)
  and `VK_INSTANCE_LAYERS=VK_LAYER_VALVE_rpo:VK_LAYER_VALVE_fdm_injection`
- with `debug`: `STEAMAPI_ARM64_LOG=1`, `XR_LOADER_DEBUG=all`, `DXVK_LOG_LEVEL=info`, and Wine's
  `+loaddll` and OpenXR channels

## Errors

Failures throw `BsArm64Error` with bs-arm64's codes: `NOT_AN_INSTANCE`, `NOT_INSTALLED`,
`UNSUPPORTED_ENGINE`, `PROTON_NOT_ARM64`, `PROTON_UNTESTED`, `PROTON_CHANGED`, `ARTIFACT_MISSING`,
`PREFIX_BUSY`, `PREFIX_FAILED`, `DOWNLOAD_FAILED`.
