# bs-arm64: the native ARM64 runtime

Builds the Windows ARM64 DLLs that let Beat Saber run as a **native ARM64 program** under ARM64
Proton (the Steam Frame), instead of emulating the x64 build with FEX: Proton's `lsteamclient` and
`wineopenxr` (Windows halves), a Steamworks API, the OpenXR loader, DXVK, BSIPA's Doorstop and a few
smaller pieces, all pure ARM64. With Unity's own Windows ARM64 player, which BSManager downloads from
Unity on the user's machine, the game runs unmodified.

On the Steam Frame (Beat Saber 1.44.1, the same replay five times, reduced graphics settings):

| | Native ARM64 | x64 via FEX |
|---|---|---|
| Frame rate | ~120 fps | ~104 fps |
| App CPU time per frame | 4.2 ms | 8.4 ms |
| System power | 14.4 W | 19.2 W |

Every Beat Saber version on Unity 6000.0.40f1 works: 1.40.9 through 1.44.1.

## In BSManager

- [`build.sh`](build.sh) builds the DLLs from pinned sources ([`versions.env`](versions.env)) and
  packages them with a `runtime.json` and a catalog entry. See [docs/BUILD.md](docs/BUILD.md).
- [`.github/workflows/bs-arm64.yaml`](../../.github/workflows/bs-arm64.yaml) builds it on GitHub and
  attaches it to `bs-arm64-v*` releases.
- [`assets/jsons/bs-arm64-releases.json`](../../assets/jsons/bs-arm64-releases.json) lists the
  releases BSManager may install, each pinned to its SHA-256.
- [`src/main/services/bs-arm64.service.ts`](../../src/main/services/bs-arm64.service.ts) downloads a
  release from this repository's GitHub releases, and BSManager's own installer
  ([`src/main/services/bs-arm64`](../../src/main/services/bs-arm64)) installs it into an instance and
  plans the native launch. Nothing from the release runs on the host. See [docs/INSTALL.md](docs/INSTALL.md).

Each build works only with the Proton versions in `PROTON_TAGS`, because `lsteamclient` and
`wineopenxr` talk directly to that Proton's own Linux libraries. When Steam updates "Proton 11.0
(ARM64)", follow [Keeping in sync with Proton](docs/BUILD.md#keeping-in-sync-with-proton).

## Docs

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): every component, and why it's needed
- [docs/INSTALL.md](docs/INSTALL.md): what BSManager's install changes, and how it launches the game
- [docs/BUILD.md](docs/BUILD.md): building, releases, keeping in sync with Proton
- [docs/UPSTREAM.md](docs/UPSTREAM.md): bugs in other projects worked around here
- [docs/LEGAL.md](docs/LEGAL.md): licenses, and what may or may not be redistributed

## History and license

Written by Daniel Varga as [bs-arm64](https://github.com/DaVarga/bs-arm64), which is continued here.
The code in this folder is MIT-licensed ([LICENSE](LICENSE)); the patches follow their upstream
licenses.
