# Installing and launching

BSManager installs a runtime release (the tarball `build.sh package` makes, unpacked) into a Beat
Saber instance and starts the game natively. The code is in
[`src/main/services/bs-arm64`](../../../src/main/services/bs-arm64), a TypeScript port of bs-arm64's
Python installer (`install/bs_arm64` up to bs-arm64 0.4.1), driven by
[`bs-arm64.service.ts`](../../../src/main/services/bs-arm64.service.ts). Nothing from the release runs
on the host.

| Module | Does |
|---|---|
| [`runtime-manifest.ts`](../../../src/main/services/bs-arm64/runtime-manifest.ts) | reads `runtime.json`, checks `SHA256SUMS` |
| [`unity-fetch.ts`](../../../src/main/services/bs-arm64/unity-fetch.ts) | downloads Unity's ARM64 player and OpenXR plugin into the cache, checked against `runtime.json` |
| [`unity-pkg.ts`](../../../src/main/services/bs-arm64/unity-pkg.ts), [`tgz.ts`](../../../src/main/services/bs-arm64/tgz.ts) | read the files we need out of Unity's `.pkg` (xar + gzip + cpio) and `.tgz`; unpack a runtime release |
| [`openxr-patch.ts`](../../../src/main/services/bs-arm64/openxr-patch.ts) | makes the UWP `UnityOpenXR.dll` load in a desktop process |
| [`bs-arm64-install.ts`](../../../src/main/services/bs-arm64/bs-arm64-install.ts) | install, uninstall, status |
| [`bs-arm64-instance.ts`](../../../src/main/services/bs-arm64/bs-arm64-instance.ts) | an instance's versions, backups and install record |
| [`bs-arm64-prefix.ts`](../../../src/main/services/bs-arm64/bs-arm64-prefix.ts) | `C:\bs-arm64` and the registry value in the prefix, programs running in it |
| [`bs-arm64-launch.ts`](../../../src/main/services/bs-arm64/bs-arm64-launch.ts), [`bs-arm64-steam.ts`](../../../src/main/services/bs-arm64/bs-arm64-steam.ts) | the command line and environment of a native launch |
| [`host-access.ts`](../../../src/main/services/bs-arm64/host-access.ts), [`command-runner.ts`](../../../src/main/services/bs-arm64/command-runner.ts) | run Proton's `wine`, see processes and Steam's files where Proton runs: this machine, or the Flatpak's host |

## Getting a release

[`BsArm64Service`](../../../src/main/services/bs-arm64.service.ts) takes the newest release in the
catalog ([`assets/jsons/bs-arm64-releases.json`](../../../assets/jsons/bs-arm64-releases.json), read
from `master` with the bundled copy as fallback) that lists the selected Proton build, and:

1. downloads `https://github.com/Zagrios/bs-manager/releases/download/<tag>/<artifact>` into
   `<BSManager cache>/bs-arm64/`;
2. checks its SHA-256 against the catalog's, before anything is unpacked;
3. unpacks it in TypeScript into a staging folder. Only regular files and directories are accepted:
   absolute paths, `..`, links, special files or a file listed twice fail the whole release, and
   the tarball must hold exactly one folder named like it (`bs-arm64-<version>-<PROTON_TAG>/`);
4. checks the unpacked files against the release's `SHA256SUMS`, and that `runtime.json` is the
   catalog's version, then moves the folder to `<BSManager cache>/bs-arm64/bs-arm64-<version>-<PROTON_TAG>/`.

A later install uses that folder again if it still matches its `SHA256SUMS`, else downloads the
release again. Catalog entries are validated strictly: the tag must be `bs-arm64-v<version>`, the
artifact `bs-arm64-<version>-*.tar.gz`. For testing a release before it is in the catalog, see
[BUILD.md](BUILD.md#testing-a-release-before-it-is-in-the-catalog).

BSManager installs (always with the mod fixes, which apply only if BSIPA is there):

- when the user switches "Native ARM64" on in the Launch tab, or on the first launch of a supported
  version (native is the default; the user's choice is kept in `<instance>/.bsm-arm64.json`);
- before a launch, when Proton was updated since the install, a newer catalog release supports the
  selected Proton, or BSIPA was added to an instance installed without the mod fixes;
- after BSIPA is installed or updated, which puts its x64 files back.

When the native build can't run (no release for the selected Proton yet, the install failed, or the
launch can't be planned), the launch uninstalls it and starts the x64 build, keeping the user's
choice so a later launch goes native again. Uninstalling needs nothing from the release.

## Install

`installBsArm64Runtime` checks everything that can fail before it changes the instance: the game's
Unity engine (from `Beat Saber_Data/globalgamemanagers`) must be `runtime.json`'s `unity.version`,
the Proton build (`<Proton>/version`) must belong to one of its `protonVersions`, the release must
have all its DLLs, and Proton must be ARM64. If the prefix doesn't exist yet, Proton creates it
(`proton run wineboot`). Install waits up to 30 s for Windows programs still running in the prefix
(processes with `WINEPREFIX=<prefix>/pfx` in `/proc`) and gives up with `PREFIX_BUSY`.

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
| `bsm-release.json` | BSManager's: the catalog release (`tag`) and the unpacked runtime (`dir`) it installed from |

Files an older release added and newer ones don't (`vcruntime140_1.dll` up to 0.2.1) stay in `added`,
so uninstall still removes them.

## Downloads

The Unity player and OpenXR plugin are downloaded on the user's machine (see [LEGAL](LEGAL.md)) into
BSManager's cache, with bs-arm64's layout: `unity-<version>/Variations/win_arm64_player_nondevelopment_mono/`
and `unity-openxr-<version>/`. The package is downloaded to a temporary file in the cache, read once,
and deleted. A local `.pkg` / `.tgz` or another URL can replace Unity's (bs-arm64's `--unity-src` /
`--openxr-src`).

The catalog pins the runtime tarball; the tarball's `runtime.json` pins Unity's files. Every player
file and the unpatched `UnityOpenXR.dll` must match their SHA-256 in `runtime.json`:

- after extracting, before anything goes into the cache. A mismatch fails the install and caches
  nothing;
- on every install, for files already in the cache. A cached player that doesn't match is discarded
  and extracted again; a cached `UnityOpenXR.dll` is downloaded again.

The cache keeps the unpatched DLL (`UnityOpenXR.uwp.dll`), and every install patches it again into
`UnityOpenXR.dll`. A player that bs-arm64 already extracted into `~/.cache/bs-arm64` is reused, after
the same check, instead of downloading the ~500 MB package again. bs-arm64's `UnityOpenXR.dll` is
already patched and can't be checked, so it isn't reused.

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

BSManager's launcher runs `reaper … -- <Proton>/proton run "<instance>/Beat Saber.exe"` where an x64
launch runs `proton run`: a user's launch options wrap the whole command (`gamemoderun %command%`),
and its game arguments (`fpfc`, …) follow it. On top of the plan's environment come the launch mods'
(`PROTON_LOG`, `OXR_PARALLEL_VIEWS`, FPFC's), then the variables in the user's launch command
(`FDM_DEBUG=enable,lo %command%`). Foveated rendering follows Beat Saber's switch in Steam.
BSManager doesn't use `debug`.

## In the Flatpak

BSManager's Flatpak runs Proton on the host (`flatpak-spawn --host`), like its other Proton commands.
The paths it writes or passes (the instance, the prefix, the symlinks to Proton's `.so` files, the
Proton and Steam folders) are the same on the host for every folder the sandbox has access to. What
the sandbox can't see is done on the host:

- **Programs in the prefix**: the sandbox's `/proc` only lists the sandbox's processes. The wait runs
  a short `bash` script on the host instead
  ([`HOST_PREFIX_PROGRAMS_SCRIPT`](../../../src/main/services/bs-arm64/command-runner.ts)) that reads
  `/proc/<pid>/environ` of the user's processes, as the check outside the Flatpak does. If it can't
  run, install fails with `PREFIX_FAILED` rather than assume an idle prefix.
- **Steam's files**: the reaper (`steamrtarm64/`) and `config/loginusers.vdf` are outside the
  Flatpak's filesystem access, so they are checked and read with `test -f` and `cat` on the host.
- **The prefix's links**: after install links `aarch64-unix/*_a64.so` to Proton's `.so` files, it
  checks with `test -f` on the host that they resolve.
- `DISPLAY` and `XDG_RUNTIME_DIR` aren't passed from the sandbox: the game gets the host session's,
  as an x64 launch does.

A timed-out command gets `SIGTERM` first, which `flatpak-spawn` passes on to the host. The Unity
files bs-arm64 left in `~/.cache/bs-arm64` aren't reused in the Flatpak, which can't read them.

## Errors

Failures throw `BsArm64Error` with bs-arm64's codes: `NOT_AN_INSTANCE`, `NOT_INSTALLED`,
`UNSUPPORTED_ENGINE`, `PROTON_NOT_ARM64`, `PROTON_UNTESTED`, `PROTON_CHANGED`, `ARTIFACT_MISSING`,
`PREFIX_BUSY`, `PREFIX_FAILED`, `DOWNLOAD_FAILED`.
