# Building

`build.sh` builds the native components from pinned sources ([versions.env](../versions.env)) into
`out/` and downloads the pinned upstream MonoMod.Core package. It works on x86_64 or aarch64 Linux;
native output is Windows ARM64 (`aarch64-w64-mingw32`), and MonoMod.Core is managed code.

Every input is pinned by content: git sources by commit (a tag is only its name), downloads by
SHA-256 (the llvm-mingw toolchain for each build host, zlib, MonoMod.Core), all over HTTPS. A
download that doesn't match stops the build. A new version of any of them needs its new pin.

## Requirements

Debian/Ubuntu packages:

```sh
sudo apt install git curl python3 make gcc patch flex bison autoconf perl \
                 cmake ninja-build meson glslang-tools
```

`build.sh` downloads the llvm-mingw toolchain (pinned release) itself.

The `monomod` step extracts the unmodified `net452` DLL from MonoMod.Core 1.3.4's official NuGet
package after checking its pinned SHA256. It requires no .NET SDK or local MonoMod patch.

On Ubuntu, `needrestart` can block an unattended `apt` behind an interactive prompt. Use
`sudo NEEDRESTART_MODE=a apt install …`.

## Steps

```sh
./build.sh                 # everything
./build.sh steam-api dxvk  # selected steps
```

| Step | What it does |
|---|---|
| `toolchain` | download llvm-mingw into `deps/` |
| `fetch` | clone Proton (tag), Wine (Proton's submodule commit), DXVK (Proton's commit, with submodules), OpenXR-SDK (tag); download zlib and Mono's `zlib-helper.c` |
| `wine-tools` | `autoreconf`, `make_specfiles`, `make_makefiles`, `make_vulkan`, then a tools-only `configure` and build of `widl`, `winebuild`, and every IDL-generated header |
| `wine-runtime` | isolated copy of Proton's pinned Wine source + `patches/wine`: build `ucrtbs64.dll`, `vcruntime140.dll`, `msvcp140.dll` as ordinary, game-local ARM64 DLLs |
| `lsteamclient` | Proton `lsteamclient/*.c` (Windows half) → `lsteamclient_a64.dll`, exports from its `.spec`, Wine builtin marker |
| `wineopenxr` | Proton `wineopenxr/{openxr_loader,loader_thunks}.c` → `wineopenxr_a64.dll`, import libs for `winevulkan`/`ntdll` generated with `winebuild --def` |
| `steam-api` | `gen.py` (flat API wrappers) + `gen_sdk_inline.py` + core/helpers → `steam_api64.dll` |
| `openxr-loader` | apply patch, CMake + Ninja → `openxr_loader.dll` |
| `dxvk` | apply patches, Meson cross build → `dxgi.dll`, `d3d11.dll` |
| `monoposixhelper` | `zlib-helper.c` + zlib → `MonoPosixHelper.dll` |
| `doorstop` | BSIPA's Doorstop + generated ARM64 winhttp stubs → `winhttp.dll` |
| `monomod` | download and verify the pinned upstream MonoMod.Core 1.3.4 NuGet package → unmodified `MonoMod.Core.dll` (net452) |
| `liv-bridge` | `src/liv-bridge/liv_bridge.c` → `LIV_Bridge.dll` (stub for the game's LIV SDK) |
| `package` | not part of the default run: runtime tarball and catalog entry in `dist/` (see below) |

A full build from scratch takes about 15–20 minutes, mostly Wine's header generation and DXVK.

The private runtime is built from source with its own UCRT name, including the C++ library's dynamic
lookups. Wine's build rules omit the builtin marker for these three DLLs, so they load from the game
folder without runtime registry overrides. `src/wine-runtime/verify.py` checks their architecture,
imports and exception-handler forwarders during the build and packaging. No binary name rewriting
is used. The runtime build uses `--enable-archs=aarch64` on either Linux host architecture.

## Releases

A release is **one build** of the DLLs, built against one Proton version (`PROTON_TAG`), and works
with one or more Proton versions (`PROTON_TAGS`). Only versions tested on the Steam Frame go into
`PROTON_TAGS`.

`./build.sh package` checks that every DLL is pure ARM64 (and `steam_api64.dll` below 350 KB), then
writes into `dist/`:

- `bs-arm64-<version>-<PROTON_TAG>.tar.gz` and its `.sha256`. The tarball holds the DLLs,
  `runtime.json`, `SHA256SUMS`, this code's `LICENSE`, the upstream licenses in `licenses/`, and
  `SOURCES.md`, which names the exact upstream sources (the LGPL source offer). Nothing in it runs
  on the host: BSManager installs the DLLs and launches the game.
- `catalog-entry.json`: the release's entry for BSManager's catalog,
  `assets/jsons/bs-arm64-releases.json`. Every tested Proton version points at the tarball, pinned to
  its SHA-256, with the tested Beat Saber and BSIPA versions.

The version is `$BS_ARM64_VERSION`, or else `dev`.

`runtime.json` tells BSManager what it needs to install the DLLs, from `versions.env`. It also pins
the SHA-256 of the Unity files BSManager downloads: the four player files (by path in
`Variations/win_arm64_player_nondevelopment_mono/`) and the OpenXR package's ARM64 `UnityOpenXR.dll`,
before it is patched. BSManager checks them before it uses them, also from its cache. A new
`UNITY_VERSION` or `UNITY_OPENXR_VERSION` needs new `UNITY_PLAYER_SHA256` and `UNITY_OPENXR_SHA256`.

```json
{
  "format": 2,
  "version": "0.5.0",
  "protonTag": "proton-11.0-3",
  "protonVersions": ["proton-11.0-3"],
  "unity": {
    "version": "6000.0.40f1", "changeset": "157d81624ddf", "openxrVersion": "1.14.3",
    "playerSha256": {"WindowsPlayer.exe": "87d6cb42…", "UnityPlayer.dll": "b9b68aea…", "…": "…"},
    "openxrSha256": "30c29d0f…"
  },
  "monomodCore": {"version": "1.3.4", "replaces": "1\\.3\\.3(-alpha\\.dev)?\\+aa4a84749"},
  "bsVersions": ["1.40.9", "…", "1.44.1"],
  "bsipaVersions": ["4.3.7"],
  "dlls": ["lsteamclient_a64.dll", "…"]
}
```

[.github/workflows/bs-arm64.yaml](../../../.github/workflows/bs-arm64.yaml) builds it on GitHub, on
`ubuntu-24.04-arm`, with `deps/` cached (keyed on `versions.env`, `patches/` and `build.sh`):

- **A change to `externals/bs-arm64`**, or running it manually (Actions → Native ARM64 runtime →
  Run workflow) → build and package. The tarball and catalog entry are attached to the run as
  artifacts, e.g. to test on a device before a release.
- **Publishing a GitHub release tagged `bs-arm64-v<version>`** → build that version and attach the
  tarball, its checksum and `catalog-entry.json` to the release. A release whose files are already
  attached is never overwritten: the catalog pins the tarball's SHA-256, and a rebuild isn't
  byte-identical. To rebuild, publish a new version.

The build job runs the pinned upstream sources' build code with a read-only token; only a separate
job, which runs nothing from the build, can write to the release.

To make a release reach users, add its `catalog-entry.json` to `assets/jsons/bs-arm64-releases.json`
(newest first). BSManager reads that file from `master`, so this needs no BSManager release. A
release for a new Proton version goes on top; the older release stays in the catalog for users
still on its Proton. BSManager downloads the tarball from the release with the entry's `tag`; see
[INSTALL.md](INSTALL.md#getting-a-release) for how it checks and unpacks it.

### Testing a release before it is in the catalog

Two environment variables let a BSManager install from another catalog. They are for development
only: BSManager reads them only when they are set, and logs a warning when it uses them. The
catalog's SHA-256 pins still apply.

| Variable | Value |
|---|---|
| `BSM_BS_ARM64_CATALOG` | a catalog file (path) or URL, in the format of `bs-arm64-releases.json`. Used alone: if it can't be read or isn't valid, BSManager offers no native runtime rather than one from its usual catalog |
| `BSM_BS_ARM64_REPOSITORY` | `owner/repo` whose GitHub releases the tarballs are downloaded from, e.g. a fork that published `bs-arm64-v0.5.0` |

For example, after publishing a `bs-arm64-v<version>` release in your fork (the workflow attaches
the tarball and `catalog-entry.json` to it):

```sh
echo "[$(cat catalog-entry.json)]" > "$HOME/BSManager/bs-arm64-test-catalog.json"
export BSM_BS_ARM64_CATALOG="$HOME/BSManager/bs-arm64-test-catalog.json"
export BSM_BS_ARM64_REPOSITORY=<you>/bs-manager
# then start BSManager from this shell
```

The path must be absolute (no `~`). In the Flatpak, pass the variables with
`flatpak run --env=BSM_BS_ARM64_CATALOG=… --env=BSM_BS_ARM64_REPOSITORY=… <app id>`, and keep the
catalog in a folder the Flatpak can read, such as `~/BSManager`.

## Keeping in sync with Proton

`lsteamclient_a64.dll` and `wineopenxr_a64.dll` must match the Proton version that runs the game.
Their unix halves are Proton's own `.so` files, and the parameter structs and call numbers can change
between versions. When Steam updates "Proton 11.0 (ARM64)":

1. Read the new version from `<Proton dir>/version` (for example `proton-11.0-2e-arm64`).
2. Compare its `lsteamclient/` and `wineopenxr/` and its `wine` and `dxvk` submodules with
   `PROTON_TAG`'s (`git diff proton-11.0-2c proton-11.0-2e -- lsteamclient wineopenxr wine dxvk` in a
   Proton checkout).
3. If `lsteamclient/` and `wineopenxr/` are unchanged, the build can stay. Test it with the new
   Proton on the device, then add the tag to `PROTON_TAGS`.
4. Otherwise set `PROTON_TAG` to the new tag, `PROTON_COMMIT` to its commit
   (`git ls-remote https://github.com/ValveSoftware/Proton.git refs/tags/<tag>`), `WINE_COMMIT` and
   `DXVK_COMMIT` to its submodule commits (`git -C Proton submodule status`), `PROTON_TAGS` to the
   new tag alone,
   `rm -rf deps obj out && ./build.sh`, test, and make a release (above).

Proton 11.0-3, for example, regenerated `wineopenxr` for OpenXR 1.1.63, so it needed step 4. All of
`patches/` applied to its Wine and DXVK unchanged.

`PROTON_TAG` is the Proton version the DLLs are built against; `PROTON_TAGS` lists the Proton
versions the release works with. Only versions tested on the Steam Frame go into `PROTON_TAGS`.

## Checks

- Every output DLL must be `IMAGE_FILE_MACHINE_ARM64` (`0xaa64`).
- `steam_api64.dll` must export everything the real SDK 1.61 one does (1,089 symbols), plus the
  older SDKs' entry points (1,100 in total).
- [tools/smoketest.cpp](../tools/smoketest.cpp): a minimal ARM64 exe that loads `lsteamclient_a64.dll`
  and prints your SteamID, login state, app ID and persona name. Build and run:
  ```sh
  deps/llvm-mingw/bin/aarch64-w64-mingw32-clang++ -O2 -Iobj/steam-api/inc -Isrc/steam-api \
      tools/smoketest.cpp obj/steam-api/flat_generated.o -o smoketest.exe -static
  # on the device, with WINEDLLPATH set up and lsteamclient_a64.dll next to the exe:
  WINEDLLPATH=… proton run smoketest.exe   # writes the result to Z:\home\steamos\smoke.log
  ```
- [tools/loadtest.c](../tools/loadtest.c): `LoadLibrary` any DLL and print the error; run with
  `WINEDEBUG=+loaddll,+module` to see why a module fails to load.
