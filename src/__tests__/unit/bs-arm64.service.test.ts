import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import fs from "fs-extra";
import {
    BsArm64Service,
    bsArm64DownloadUrl,
    bsArm64ModsUnavailable,
    findBsArm64Release,
    isBsArm64Catalog,
    isGitHubRepository,
    pickArm64ProtonFolder,
    toBsArm64CustomError,
} from "main/services/bs-arm64.service";
import { BsArm64Error as BsArm64InstallError, BsArm64ErrorCode } from "main/services/bs-arm64/bs-arm64-error";
import { localHostAccess } from "main/services/bs-arm64/host-access";
import { NativeLaunchPlan } from "main/services/bs-arm64/bs-arm64-launch";
import { spawnCommandRunner } from "main/services/bs-arm64/command-runner";
import { SteamService } from "main/services/steam.service";
import { StaticConfigurationService } from "main/services/static-configuration.service";
import { BsModsManagerService } from "main/services/mods/bs-mods-manager.service";
import { lastValueFrom, Observable } from "rxjs";
import { BSVersion } from "shared/bs-version.interface";
import { BSLaunchEvent, BSLaunchEventData, BSLaunchWarning } from "shared/models/bs-launch";
import { CustomError } from "shared/models/exceptions/custom-error.class";
import {
    BS_ARM64_RELEASES_URL,
    BsArm64Error,
    BsArm64InstallerErrorCode,
    BsArm64ModsUnavailable,
    BsArm64Progress,
    BsArm64Release,
    BsArm64Unsupported,
} from "shared/models/bs-arm64/bs-arm64.model";
import { BsArm64Device, gnuTgz, read, write } from "../bs-arm64-fixture";

jest.mock("electron", () => ({ app: { getPath: () => "", getVersion: () => "0.0.0" } }));
jest.mock("main/services/bs-arm64/command-runner", () => ({
    ...jest.requireActual("main/services/bs-arm64/command-runner"),
    spawnCommandRunner: jest.fn(),
}));
jest.mock("electron-log", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock("main/services/bs-local-version.service", () => ({ BSLocalVersionService: { getInstance: jest.fn() } }));
jest.mock("main/services/installation-location.service", () => ({ InstallationLocationService: { getInstance: jest.fn() } }));
jest.mock("main/services/linux.service", () => ({ LinuxService: { getInstance: jest.fn() } }));
jest.mock("main/services/request.service", () => ({ RequestService: { getInstance: jest.fn() } }));
jest.mock("main/services/steam.service", () => ({ SteamService: { getInstance: jest.fn() } }));
jest.mock("main/services/utils.service", () => ({ UtilsService: { getInstance: jest.fn() } }));
jest.mock("main/services/mods/bs-mods-manager.service", () => ({ BsModsManagerService: { getInstance: jest.fn() } }));
// An in-memory static config (BSManager's electron-store)
jest.mock("main/services/static-configuration.service", () => {
    const store = new Map<string, unknown>();
    const config = {
        store,
        has: (key: string) => store.has(key),
        get: (key: string) => store.get(key),
        set: async (key: string, value: unknown) => { store.set(key, value); },
        delete: (key: string) => { store.delete(key); },
    };
    return { StaticConfigurationService: { getInstance: () => config } };
});

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

/** A catalog entry as build.sh writes it (catalog-entry.json) */
function release(version: string, protonVersions: BsArm64Release["protonVersions"], extra: Partial<BsArm64Release> = {}): BsArm64Release {
    return { version, tag: `bs-arm64-v${version}`, protonVersions, bsVersions: ["1.44.1"], bsipaVersions: ["4.3.7"], ...extra };
}

function asset(version: string, proton: string, sha256 = SHA_A): BsArm64Release["protonVersions"][string] {
    return { artifact: `bs-arm64-${version}-${proton}.tar.gz`, sha256 };
}

describe("bs-arm64 release catalog", () => {
    it("accepts the catalog bundled with BSManager (empty until BSManager's first runtime release)", async () => {
        const bundled = await fs.readJson(path.join(__dirname, "../../../assets/jsons/bs-arm64-releases.json"));
        expect(isBsArm64Catalog(bundled)).toBe(true);
    });

    it("accepts build.sh's catalog entries, with a pinned SHA-256 for every asset", () => {
        expect(isBsArm64Catalog([release("0.5.0", { "proton-11.0-3": asset("0.5.0", "proton-11.0-3") })])).toBe(true);
        expect(isBsArm64Catalog([release("0.5.1-rc.1", { "proton-11.0-3": asset("0.5.1-rc.1", "proton-11.0-3") })])).toBe(true);
        expect(isBsArm64Catalog([])).toBe(true);
    });

    it("rejects assets without a valid SHA-256", () => {
        const { artifact } = asset("0.5.0", "proton-11.0-3");
        expect(isBsArm64Catalog([release("0.5.0", { "proton-11.0-3": { artifact } as never })])).toBe(false);
        expect(isBsArm64Catalog([release("0.5.0", { "proton-11.0-3": { artifact, sha256: "ABC" } })])).toBe(false);
    });

    it("rejects artifact names and tags that could leave the download URL or cache dir", () => {
        const ok = asset("0.5.0", "proton-11.0-3");
        const withArtifact = (artifact: string) => [release("0.5.0", { "proton-11.0-3": { ...ok, artifact } })];
        expect(isBsArm64Catalog(withArtifact("../bs-arm64-0.5.0-x.tar.gz"))).toBe(false);
        expect(isBsArm64Catalog(withArtifact("bs-arm64-0.5.0-..tar.gz"))).toBe(false);
        expect(isBsArm64Catalog(withArtifact("evil.sh"))).toBe(false);
        // Another release's tarball
        expect(isBsArm64Catalog(withArtifact("bs-arm64-0.4.0-proton-11.0-3.tar.gz"))).toBe(false);
        expect(isBsArm64Catalog([release("0.5.0", { "../x": ok })])).toBe(false);
        expect(isBsArm64Catalog([release("0.5.0/../x", { "proton-11.0-3": ok })])).toBe(false);
        expect(isBsArm64Catalog([release("latest", { "proton-11.0-3": ok })])).toBe(false);
    });

    it("accepts only bs-arm64-v<version> tags", () => {
        const assets = { "proton-11.0-3": asset("0.5.0", "proton-11.0-3") };
        expect(isBsArm64Catalog([release("0.5.0", assets, { tag: "v0.5.0" })])).toBe(false);
        expect(isBsArm64Catalog([release("0.5.0", assets, { tag: "bs-arm64-v0.5.1" })])).toBe(false);
        expect(isBsArm64Catalog([release("0.5.0", assets, { tag: "bs-arm64-v0.5.0/../../v1.0.0" })])).toBe(false);
        expect(isBsArm64Catalog([{ ...release("0.5.0", assets), tag: undefined }])).toBe(false);
        // DaVarga/bs-arm64's catalog format (#1160)
        expect(isBsArm64Catalog([{ ...release("v0.4.1", { "proton-11.0-2c": asset("v0.4.1", "proton-11.0-2c") }), tag: undefined }])).toBe(false);
    });

    it("rejects anything that isn't a list of releases", () => {
        expect(isBsArm64Catalog({})).toBe(false);
        expect(isBsArm64Catalog([{ version: "0.5.0", tag: "bs-arm64-v0.5.0" }])).toBe(false);
        expect(isBsArm64Catalog([release("0.5.0", [] as never)])).toBe(false);
        expect(isBsArm64Catalog(undefined)).toBe(false);
    });

    it("accepts only owner/repo for the repository override", () => {
        expect(isGitHubRepository("yutamago/bs-manager")).toBe(true);
        expect(isGitHubRepository("Zagrios/bs-manager.v2")).toBe(true);
        for (const bad of ["bs-manager", "a/b/c", "../x", "a/..", "evil.com/x?y", "", undefined]) {
            expect([bad, isGitHubRepository(bad)]).toEqual([bad, false]);
        }
    });
});

describe("findBsArm64Release", () => {
    const v050 = release("0.5.0", {
        "proton-11.0-2c": asset("0.5.0", "proton-11.0-2c"),
        "proton-11.0-3": asset("0.5.0", "proton-11.0-3", SHA_B),
    });
    const v051 = release("0.5.1", {
        "proton-11.0-3": asset("0.5.1", "proton-11.0-3"),
        // Same files as 3
        "proton-11.0-3b": asset("0.5.1", "proton-11.0-3"),
    });
    const catalog = [v051, v050];

    it("picks the newest release with an asset for the Proton build", () => {
        expect(findBsArm64Release(catalog, "proton-11.0-3-arm64")).toEqual({ release: v051, asset: v051.protonVersions["proton-11.0-3"] });
        expect(findBsArm64Release(catalog, "proton-11.0-3b-arm64")?.asset.artifact).toBe("bs-arm64-0.5.1-proton-11.0-3.tar.gz");
        // Another build that only starts like a catalog tag
        expect(findBsArm64Release(catalog, "proton-11.0-3-beta-arm64")).toBeUndefined();
    });

    it("falls back to an older release that still supports the Proton build", () => {
        expect(findBsArm64Release(catalog, "proton-11.0-2c-arm64")).toEqual({ release: v050, asset: v050.protonVersions["proton-11.0-2c"] });
    });

    it("supports only the Proton builds the catalog lists, matched exactly", () => {
        expect(findBsArm64Release(catalog, "GE-Proton11-7")).toBeUndefined();
        expect(findBsArm64Release(catalog, "proton-11.0-3bd-arm64")).toBeUndefined();
    });

    it("finds nothing without a Proton build", () => {
        expect(findBsArm64Release(catalog, undefined)).toBeUndefined();
    });

    it("downloads from BSManager's own releases, by the release's tag", () => {
        const match = { release: v051, asset: v051.protonVersions["proton-11.0-3b"] };
        expect(bsArm64DownloadUrl(match))
            .toBe("https://github.com/Zagrios/bs-manager/releases/download/bs-arm64-v0.5.1/bs-arm64-0.5.1-proton-11.0-3.tar.gz");
        expect(bsArm64DownloadUrl(match, "yutamago/bs-manager"))
            .toBe("https://github.com/yutamago/bs-manager/releases/download/bs-arm64-v0.5.1/bs-arm64-0.5.1-proton-11.0-3.tar.gz");
    });
});

describe("bsArm64ModsUnavailable", () => {
    const v041 = release("0.5.0", {});

    it("offers mod support for a BSIPA version the release was tested with", () => {
        expect(bsArm64ModsUnavailable(v041, "4.3.7")).toBeUndefined();
    });

    it("installs without mods when there is no BSIPA", () => {
        expect(bsArm64ModsUnavailable(v041, undefined)).toBe(BsArm64ModsUnavailable.NO_BSIPA);
    });

    it("installs without mods for an untested BSIPA version", () => {
        expect(bsArm64ModsUnavailable(v041, "4.3.8")).toBe(BsArm64ModsUnavailable.BSIPA_NOT_SUPPORTED);
    });
});

describe("getCatalog", () => {
    let assets: string;
    let getJSON: jest.Mock;
    let env: NodeJS.ProcessEnv;
    const remote = [release("0.5.1", { "proton-11.0-3": asset("0.5.1", "proton-11.0-3", SHA_B) })];
    const bundled = [release("0.5.0", { "proton-11.0-3": asset("0.5.0", "proton-11.0-3") })];

    const service = () => {
        (BsArm64Service as unknown as { instance?: BsArm64Service }).instance = undefined;
        const s = BsArm64Service.getInstance() as unknown as Record<string, unknown>;
        s.request = { getJSON };
        s.utils = { getAssestsJsonsPath: () => assets };
        s.installLocation = { cachePath: () => path.join(assets, "cache") };
        s.env = env;
        return s as unknown as { getCatalog(o?: { refresh?: boolean }): Promise<BsArm64Release[]>; downloadRepository(): string };
    };

    beforeEach(async () => {
        assets = await fs.mkdtemp(path.join(os.tmpdir(), "bsm-arm64-assets-"));
        await fs.outputJson(path.join(assets, "bs-arm64-releases.json"), bundled);
        getJSON = jest.fn(async () => ({ data: remote, headers: {} }));
        env = {};
    });

    afterEach(async () => {
        await fs.remove(assets);
    });

    it("uses the catalog from BSManager's repository", async () => {
        await expect(service().getCatalog()).resolves.toEqual(remote);
        expect(getJSON).toHaveBeenCalledWith(BS_ARM64_RELEASES_URL, expect.objectContaining({ retryLimit: 0 }));
    });

    it("falls back to the bundled catalog when offline", async () => {
        getJSON.mockRejectedValue(new Error("offline"));
        await expect(service().getCatalog()).resolves.toEqual(bundled);
    });

    it("uses the last catalog fetched when offline, before the bundled one", async () => {
        await service().getCatalog();
        getJSON.mockRejectedValue(new Error("offline"));
        await expect(service().getCatalog()).resolves.toEqual(remote);
    });

    it("falls back to the bundled catalog when the remote one is invalid", async () => {
        getJSON.mockResolvedValue({ data: [{ version: "9.9.9", protonVersions: { x: { artifact: "bs-arm64-x.tar.gz" } } }], headers: {} });
        await expect(service().getCatalog()).resolves.toEqual(bundled);
    });

    it("asks again only after a while, or when refreshing before an install", async () => {
        const s = service();
        await s.getCatalog();
        await s.getCatalog();
        expect(getJSON).toHaveBeenCalledTimes(1);
        await s.getCatalog({ refresh: true });
        expect(getJSON).toHaveBeenCalledTimes(2);
    });

    it("uses only the developer's catalog file when BSM_BS_ARM64_CATALOG is set", async () => {
        const file = path.join(assets, "dev-catalog.json");
        const dev = [release("0.6.0-dev.1", { "proton-11.0-3": asset("0.6.0-dev.1", "proton-11.0-3") })];
        await fs.outputJson(file, dev);
        env = { BSM_BS_ARM64_CATALOG: file };
        await expect(service().getCatalog()).resolves.toEqual(dev);
        expect(getJSON).not.toHaveBeenCalled();
    });

    it("downloads the developer's catalog from a URL", async () => {
        env = { BSM_BS_ARM64_CATALOG: "https://example.org/catalog.json" };
        await expect(service().getCatalog()).resolves.toEqual(remote);
        expect(getJSON).toHaveBeenCalledWith("https://example.org/catalog.json", expect.objectContaining({ retryLimit: 0 }));
    });

    it("offers nothing, rather than another catalog, when the developer's catalog is missing or invalid", async () => {
        env = { BSM_BS_ARM64_CATALOG: path.join(assets, "missing.json") };
        await expect(service().getCatalog()).resolves.toEqual([]);
        await fs.outputJson(path.join(assets, "invalid.json"), [{ version: "0.5.0" }]);
        env = { BSM_BS_ARM64_CATALOG: path.join(assets, "invalid.json") };
        await expect(service().getCatalog()).resolves.toEqual([]);
    });

    it("downloads from the repository BSM_BS_ARM64_REPOSITORY names, if it is an owner/repo", () => {
        expect(service().downloadRepository()).toBe("Zagrios/bs-manager");
        env = { BSM_BS_ARM64_REPOSITORY: "yutamago/bs-manager" };
        expect(service().downloadRepository()).toBe("yutamago/bs-manager");
        env = { BSM_BS_ARM64_REPOSITORY: "evil.com/x/../y" };
        expect(() => service().downloadRepository()).toThrow("is not an owner/repo");
    });
});

describe("toBsArm64CustomError", () => {
    it("shows the installer's errors with their translated message", () => {
        const error = toBsArm64CustomError(new BsArm64InstallError(BsArm64ErrorCode.PREFIX_BUSY, "still running in /c/pfx: Beat Saber.exe"));
        expect(error).toMatchObject({
            code: BsArm64Error.INSTALLER_FAILED,
            data: BsArm64InstallerErrorCode.PREFIX_BUSY,
            message: "still running in /c/pfx: Beat Saber.exe",
        });
    });

    it("keeps BSManager's own errors and wraps anything else", () => {
        const own = new CustomError("checksum", BsArm64Error.CHECKSUM_MISMATCH);
        expect(toBsArm64CustomError(own)).toBe(own);
        expect(toBsArm64CustomError(new Error("EACCES"))).toMatchObject({ code: BsArm64Error.INSTALLER_FAILED, data: undefined, message: "EACCES" });
    });

    it("has a translated message for every installer error code", () => {
        expect(Object.values(BsArm64ErrorCode).sort()).toEqual(Object.values(BsArm64InstallerErrorCode).sort());
    });
});

describe("install / uninstall", () => {
    const VERSION = { BSVersion: "1.44.1" } as BSVersion;
    const NAME = "bs-arm64-0.5.0-proton-11.0-3";
    const URL = `https://github.com/Zagrios/bs-manager/releases/download/bs-arm64-v0.5.0/${NAME}.tar.gz`;

    let device: BsArm64Device;
    let service: BsArm64Service;
    let internals: Record<string, unknown>;
    let downloads: string[];
    let tarball: Buffer;
    let downloadFails: boolean;

    const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
    const unpacked = () => path.join(device.cache, NAME);

    /** The tarball build.sh package makes from the runtime files, with extra members */
    const releaseTarball = (extra: Parameters<typeof gnuTgz>[0] = []) => {
        const files = fs.readdirSync(device.runtime).sort();
        const sums = files.map(f => `${sha256(read(path.join(device.runtime, f)))}  ${f}\n`).join("");
        return gnuTgz([
            { name: `${NAME}/`, type: "5" },
            ...files.map(f => ({ name: `${NAME}/${f}`, data: read(path.join(device.runtime, f)) })),
            { name: `${NAME}/SHA256SUMS`, data: sums },
            ...extra,
        ]);
    };

    /** The catalog pins the tarball's SHA-256 (or another) */
    const useCatalog = (sha = sha256(tarball)) => {
        const entry = release("0.5.0", { "proton-11.0-3": { artifact: `${NAME}.tar.gz`, sha256: sha } });
        internals.request = {
            getJSON: jest.fn(async () => ({ data: [entry], headers: {} })),
            downloadFile: (url: string, dest: string) => new Observable(obs => {
                downloads.push(url);
                if (downloadFails) {
                    obs.error(new Error("offline"));
                    return;
                }
                fs.writeFile(dest, tarball).then(() => {
                    obs.next({ current: tarball.length, total: tarball.length });
                    obs.complete();
                }, e => obs.error(e));
            }),
        };
    };

    const install = () => lastValueFrom(service.install(VERSION), { defaultValue: undefined });
    const uninstall = (keepChoice = false) => lastValueFrom(service.uninstall(VERSION, { keepChoice }), { defaultValue: undefined });
    const choice = () => fs.readJson(device.inInstance(".bsm-arm64.json")).catch((): undefined => undefined);
    const cacheLeftovers = () => fs.readdirSync(device.cache).filter(f => f.endsWith(".part") || f.endsWith(".tmp"));

    beforeEach(() => {
        device = new BsArm64Device();
        downloads = [];
        downloadFails = false;
        // The runtime as BSManager downloads it, not pre-unpacked
        tarball = releaseTarball();

        (BsArm64Service as unknown as { instance?: BsArm64Service }).instance = undefined;
        service = BsArm64Service.getInstance();
        internals = service as unknown as Record<string, unknown>;
        internals.linux = {
            isArm64Wine: () => true,
            getProtonBuild: () => "proton-11.0-3-arm64",
            getProtonFolder: () => device.proton,
            getCompatDataPath: () => device.prefix,
        };
        internals.localVersions = { getInstalledVersionPath: async () => device.instance };
        internals.env = {};
        internals.host = localHostAccess(device.proc);
        jest.spyOn(service as any, "cacheDir").mockReturnValue(device.cache);
        jest.spyOn(service as any, "isLinuxArm64").mockReturnValue(true);
        jest.mocked(SteamService.getInstance).mockReturnValue({ getSteamPath: async () => device.steam } as never);
        jest.mocked(spawnCommandRunner).mockReturnValue(device.run);
        useCatalog();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        device.cleanup();
    });

    it("downloads the release from BSManager's repository, checks it, unpacks it and installs it", async () => {
        await install();
        const progress: BsArm64Progress[] = [];
        await new Promise<void>((resolve, reject) => {
            service.install(VERSION).subscribe({ next: p => progress.push(p), error: reject, complete: resolve });
        });

        expect(downloads).toEqual([URL]);
        expect(read(device.inInstance("Beat Saber.exe")).toString()).toBe("ARM64 unity WindowsPlayer.exe");
        expect(read(device.inInstance("dxgi.dll")).toString()).toBe("new artifact dxgi.dll");
        expect(await fs.readJson(device.inInstance(".bs-arm64/bsm-release.json"))).toEqual({ tag: "bs-arm64-v0.5.0", dir: unpacked() });
        expect(await choice()).toEqual({ native: true });
        expect(read(path.join(unpacked(), "runtime.json")).toString()).toBe(read(path.join(device.runtime, "runtime.json")).toString());
        expect(cacheLeftovers()).toEqual([]);
        // The second install used the unpacked runtime
        expect(progress.map(p => p.log)).toContain(`Using ${NAME}`);
        expect(device.commands.map(c => path.basename(c.file))).toEqual(["wine", "wineserver", "wine", "wineserver"]);
    });

    it("downloads again when the unpacked runtime was changed", async () => {
        await install();
        write(path.join(unpacked(), "dxgi.dll"), "tampered");
        await install();
        expect(downloads).toEqual([URL, URL]);
        expect(read(path.join(unpacked(), "dxgi.dll")).toString()).toBe("new artifact dxgi.dll");
    });

    it("refuses a tarball whose SHA-256 isn't the catalog's, before unpacking it", async () => {
        useCatalog("0".repeat(64));
        await expect(install()).rejects.toMatchObject({ code: BsArm64Error.CHECKSUM_MISMATCH });
        expect(fs.existsSync(unpacked())).toBe(false);
        expect(cacheLeftovers()).toEqual([]);
        expect(read(device.inInstance("Beat Saber.exe")).toString()).toBe(device.originals["Beat Saber.exe"]);
    });

    it.each([
        ["a link", [{ name: `${NAME}/evil`, type: "2" as const, linkName: "/etc/passwd" }]],
        ["a file outside its directory", [{ name: "bs-arm64-0.5.0-other/x.dll", data: "x" }]],
        ["a file SHA256SUMS doesn't match", [{ name: `${NAME}/SHA256SUMS`, data: `${"0".repeat(64)}  dxgi.dll\n` }]],
    ])("refuses a pinned tarball with %s", async (_what, extra) => {
        tarball = releaseTarball(extra);
        useCatalog();
        await expect(install()).rejects.toMatchObject({ code: BsArm64Error.INSTALLER_FAILED, data: BsArm64InstallerErrorCode.ARTIFACT_MISSING });
        expect(fs.existsSync(unpacked())).toBe(false);
        expect(cacheLeftovers()).toEqual([]);
    });

    it("reports a failed download with its code", async () => {
        downloadFails = true;
        await expect(install()).rejects.toMatchObject({ code: BsArm64Error.INSTALLER_FAILED, data: BsArm64InstallerErrorCode.DOWNLOAD_FAILED });
        expect(cacheLeftovers()).toEqual([]);
    });

    it("downloads from the developer's repository when BSM_BS_ARM64_REPOSITORY is set", async () => {
        internals.env = { BSM_BS_ARM64_REPOSITORY: "yutamago/bs-manager" };
        await install();
        expect(downloads).toEqual([URL.replace("Zagrios/", "yutamago/")]);
    });

    it("reports the installer's errors with their code", async () => {
        write(device.inInstance("Beat Saber_Data/globalgamemanagers"), "\u00006000.1.0f1\u0000 1.46.0_1");
        await expect(install()).rejects.toMatchObject({ code: BsArm64Error.INSTALLER_FAILED, data: BsArm64InstallerErrorCode.UNSUPPORTED_ENGINE });
    });

    it("says there is no release for an unsupported Proton", async () => {
        (internals.linux as Record<string, unknown>).getProtonBuild = () => "proton-12.0-1-arm64";
        await expect(install()).rejects.toMatchObject({ code: BsArm64Error.NO_MATCHING_RELEASE, data: "proton-12.0-1-arm64" });
    });

    it("uninstalls offline and remembers the x64 choice", async () => {
        await install();
        downloadFails = true;
        await uninstall();
        expect(read(device.inInstance("Beat Saber.exe")).toString()).toBe(device.originals["Beat Saber.exe"]);
        expect(fs.existsSync(device.inInstance(".bs-arm64"))).toBe(false);
        expect(await choice()).toEqual({ native: false });
        expect(downloads).toEqual([URL]);
    });

    it("only records the choice when switching off a version that isn't installed", async () => {
        await uninstall();
        expect(await choice()).toEqual({ native: false });
        await uninstall(true);
        expect(read(device.inInstance("Beat Saber.exe")).toString()).toBe(device.originals["Beat Saber.exe"]);
    });

    it("reports the instance's state", async () => {
        jest.mocked(BsModsManagerService.getInstance).mockReturnValue({ getBsipaVersion: async () => "4.3.7" } as never);
        expect(await service.getStatus(VERSION)).toMatchObject({ installed: false, ready: false, native: true, installedRelease: undefined });
        await install();
        expect(await service.getStatus(VERSION)).toMatchObject({
            installed: true, mods: true, ready: true, native: true, installedRelease: "bs-arm64-v0.5.0",
            protonVersion: "proton-11.0-3-arm64", supportedVersions: ["1.44.1"], bsipaVersion: "4.3.7",
        });
        device.setProton("proton-11.0-3b");
        expect(await service.getStatus(VERSION)).toMatchObject({ installed: true, ready: false });
    });

    describe("launch", () => {
        const prepare = (launchMods: string[] = [], events: BSLaunchEventData[] = []) =>
            service.prepareLaunch(VERSION, device.instance, launchMods as never, e => events.push(e));

        it("turns off Adaptive SFX and Screen Distortion with the launch option, and puts them back once it's off", async () => {
            const dir = path.join(device.prefix, "pfx/drive_c/users/steamuser/AppData/LocalLow/Hyperbolic Magnetism/Beat Saber");
            const playerData = () => fs.readJson(path.join(dir, "PlayerData.dat")).then(d => d.localPlayers[0].playerSpecificSettings.adaptiveSfx);
            const screenDistortion = () => fs.readFile(path.join(dir, "settings.ini"), "utf8").then(s => /quality\.screen_displacement_fx=(\w+)/.exec(s)?.[1]);
            const { store } = StaticConfigurationService.getInstance() as unknown as { store: Map<string, unknown> };
            store.clear();
            await fs.outputJson(path.join(dir, "PlayerData.dat"), { localPlayers: [{ playerSpecificSettings: { adaptiveSfx: true, sfxVolume: 0.7 } }] });
            await fs.outputFile(path.join(dir, "settings.ini"), "# BeatSaber.Settings (local only)\r\nquality.screen_displacement_fx=true\r\nquality.smoke_graphics=true\r\n");

            await prepare(["frame_performance_settings"]);
            expect(await playerData()).toBe(false);
            expect(await screenDistortion()).toBe("false");
            expect(store.get("bs-arm64-frame-settings-applied")).toBe(true);

            // Option off: back to the game's defaults, once
            await prepare([]);
            expect(await playerData()).toBe(true);
            expect(await screenDistortion()).toBe("true");
            expect(store.has("bs-arm64-frame-settings-applied")).toBe(false);

            // Settings BSManager didn't change are left alone
            await fs.outputFile(path.join(dir, "settings.ini"), "quality.screen_displacement_fx=false\r\n");
            await prepare([]);
            expect(await screenDistortion()).toBe("false");
        });

        it("installs on the first launch and starts the game under Steam's reaper", async () => {
            const events: BSLaunchEventData[] = [];
            const plan = await prepare([], events);
            // "Preparing", then the progress of each download (for the progress bar)
            expect(events[0]).toEqual({ type: BSLaunchEvent.BS_ARM64_PREPARING });
            expect(events.slice(1).every(e => e.type === BSLaunchEvent.BS_ARM64_PROGRESS)).toBe(true);
            expect(events.slice(1).map(e => e.data)).toContainEqual({ step: "runtime-download", percent: 100 });
            expect(plan.wrapper).toEqual([path.join(device.steam, "steamrtarm64/reaper"), "SteamLaunch", "AppId=620980", "--"]);
            expect(plan.command).toEqual([path.join(device.proton, "proton"), "run", device.inInstance("Beat Saber.exe")]);
            expect(plan.env).toMatchObject({
                WINEDLLPATH: path.join(device.prefix, "pfx/drive_c/bs-arm64"),
                STEAM_COMPAT_DATA_PATH: device.prefix,
                STEAM_COMPAT_CLIENT_INSTALL_PATH: device.steam,
                DISPLAY: ":0",
            });
            expect(plan.foveation).toBe(false);
            // Ready now: the next launch starts right away
            const again: BSLaunchEventData[] = [];
            await prepare([], again);
            expect(again).toEqual([]);
            expect(downloads).toEqual([URL]);
        });

        it("follows Steam's Foveated Rendering switch", async () => {
            expect((await prepare()).foveation).toBe(false);
            device.setFoveation(true);
            expect((await prepare()).foveation).toBe(true);
        });

        it("leaves the display variables to the host session in the Flatpak", async () => {
            internals.flatpak = true;
            internals.env = { DISPLAY: ":99.0", XDG_RUNTIME_DIR: "/run/user/1000" };
            const { env } = await prepare();
            expect(env.DISPLAY).toBeUndefined();
            expect(env.XDG_RUNTIME_DIR).toBeUndefined();
            expect(env.WINEDLLPATH).toBeDefined();
        });

        it("repairs the prefix runtime after a Proton update", async () => {
            await install();
            device.setProton("proton-11.0-3b");
            (internals.linux as Record<string, unknown>).getProtonBuild = () => "proton-11.0-3b-arm64";
            const entry = release("0.5.0", { "proton-11.0-3b": { artifact: `${NAME}.tar.gz`, sha256: sha256(tarball) } });
            (internals.request as Record<string, unknown>).getJSON = jest.fn(async () => ({ data: [entry], headers: {} }));
            internals.catalog = undefined;
            const events: BSLaunchEventData[] = [];
            expect((await prepare([], events)).command[0]).toBe(path.join(device.proton, "proton"));
            expect(events).toEqual([{ type: BSLaunchEvent.BS_ARM64_PREPARING }]);
        });

        it("launches x64 when the install fails, with the reason", async () => {
            downloadFails = true;
            const events: BSLaunchEventData[] = [];
            await expect(prepare([], events)).resolves.toBeUndefined();
            expect(events).toEqual([
                { type: BSLaunchEvent.BS_ARM64_PREPARING },
                { type: BSLaunchWarning.BS_ARM64_FALLBACK, data: BsArm64InstallerErrorCode.DOWNLOAD_FAILED },
            ]);
            expect(read(device.inInstance("Beat Saber.exe")).toString()).toBe(device.originals["Beat Saber.exe"]);
        });
    });
});

describe("prepareLaunch", () => {
    const VERSION = { BSVersion: "1.44.1" } as BSVersion;
    const v041 = release("0.4.1", { "proton-11.0-2c": asset("0.4.1", "proton-11.0-2c") });

    let root: string;
    let instance: string;
    let releaseDir: string;
    let state: { installed: boolean; mods: boolean; ready: boolean };
    let planFails: boolean;
    let installFails: boolean;
    let events: BSLaunchEventData[];
    let service: BsArm64Service;
    let install: jest.SpyInstance;
    let uninstall: jest.SpyInstance;

    const releaseFile = () => path.join(instance, ".bs-arm64", "bsm-release.json");
    const choice = () => fs.readJson(path.join(instance, ".bsm-arm64.json")).catch((): undefined => undefined);
    const installedAs = async (tag: string) => {
        await fs.outputJson(releaseFile(), { tag, dir: releaseDir });
        state = { installed: true, mods: true, ready: true };
    };
    const prepare = () => service.prepareLaunch(VERSION, instance, [], e => events.push(e));
    // What planNativeLaunch returns, here without a real install
    const PLAN = { wrapper: [], command: ["/proton/proton", "run", "Beat Saber.exe"] } as unknown as NativeLaunchPlan;

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), "bsm-arm64-"));
        instance = path.join(root, "instance");
        releaseDir = path.join(root, "bs-arm64-0.4.1-proton-11.0-2c");
        await fs.ensureDir(instance);
        state = { installed: false, mods: false, ready: false };
        planFails = false;
        installFails = false;
        events = [];

        (BsArm64Service as unknown as { instance?: BsArm64Service }).instance = undefined;
        service = BsArm64Service.getInstance();
        const internals = service as unknown as Record<string, unknown>;
        internals.linux = { isArm64Wine: () => true, getProtonBuild: () => "proton-11.0-2c-arm64" };
        internals.catalog = { releases: [v041], time: Date.now(), fresh: true };
        jest.spyOn(service as any, "isLinuxArm64").mockReturnValue(true);
        jest.spyOn(service as any, "instanceState").mockImplementation(async () => state);
        jest.spyOn(service as any, "planLaunch").mockImplementation(async () => {
            if (planFails) { throw new BsArm64InstallError(BsArm64ErrorCode.PROTON_CHANGED, "Proton changed"); }
            return PLAN;
        });
        // What install and uninstall leave behind, without installing anything
        install = jest.spyOn(service, "install").mockImplementation(() => new Observable(obs => {
            (async () => {
                if (installFails) { throw new CustomError("download failed", BsArm64Error.INSTALLER_FAILED, BsArm64InstallerErrorCode.DOWNLOAD_FAILED); }
                await installedAs("bs-arm64-v0.4.1");
                await fs.writeJson(path.join(instance, ".bsm-arm64.json"), { native: true });
                state = { installed: true, mods: true, ready: true };
            })().then(() => obs.complete(), e => obs.error(e));
        }));
        uninstall = jest.spyOn(service, "uninstall").mockImplementation((_v, { keepChoice = false } = {}) => new Observable(obs => {
            (async () => {
                await fs.remove(path.join(instance, ".bs-arm64"));
                state = { installed: false, mods: false, ready: false };
                if (!keepChoice) { await fs.writeJson(path.join(instance, ".bsm-arm64.json"), { native: false }); }
            })().then(() => obs.complete(), e => obs.error(e));
        }));
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        await fs.remove(root);
    });

    it("launches an up-to-date native instance as it is", async () => {
        await installedAs("bs-arm64-v0.4.1");
        await expect(prepare()).resolves.toBe(PLAN);
        expect(install).not.toHaveBeenCalled();
        expect(events).toEqual([]);
    });

    it("repairs the native build after a Proton update, then launches it", async () => {
        await installedAs("bs-arm64-v0.4.1");
        state = { installed: true, mods: true, ready: false };
        await expect(prepare()).resolves.toBe(PLAN);
        expect(install).toHaveBeenCalledTimes(1);
        expect(events).toEqual([{ type: BSLaunchEvent.BS_ARM64_PREPARING }]);
    });

    it("updates to the catalog's newer release", async () => {
        await installedAs("bs-arm64-v0.4.0");
        await expect(prepare()).resolves.toBe(PLAN);
        expect(install).toHaveBeenCalledTimes(1);
    });

    it("adds the mod fixes when BSIPA is installed in an instance installed without them", async () => {
        await installedAs("bs-arm64-v0.4.1");
        state = { installed: true, mods: false, ready: true };
        await fs.outputFile(path.join(instance, "Beat Saber_Data", "Managed", "IPA.Injector.dll"), "");
        await prepare();
        expect(install).toHaveBeenCalledTimes(1);
    });

    it("falls back to x64 when no release supports the Proton build yet, and comes back when one does", async () => {
        await installedAs("bs-arm64-v0.4.1");
        (service as unknown as Record<string, unknown>).linux = { isArm64Wine: () => true, getProtonBuild: () => "proton-11.0-3-arm64" };

        await expect(prepare()).resolves.toBeUndefined();
        expect(events).toEqual([{ type: BSLaunchWarning.BS_ARM64_FALLBACK, data: BsArm64Unsupported.NO_RELEASE }]);
        expect(await fs.pathExists(releaseFile())).toBe(false);
        expect(await choice()).toBeUndefined();

        // The catalog now has a release for Proton 11.0-3
        (service as unknown as Record<string, unknown>).catalog = {
            releases: [release("0.5.0", { "proton-11.0-3": asset("0.5.0", "proton-11.0-3") }), v041], time: Date.now(), fresh: true,
        };
        events = [];
        await expect(prepare()).resolves.toBe(PLAN);
        expect(events).toEqual([{ type: BSLaunchEvent.BS_ARM64_PREPARING }]);
    });

    it("keeps launching a working native build while only an offline catalog is available", async () => {
        await installedAs("bs-arm64-v0.4.1");
        (service as unknown as Record<string, unknown>).catalog = { releases: [], time: Date.now(), fresh: false };
        await expect(prepare()).resolves.toBe(PLAN);
        expect(uninstall).not.toHaveBeenCalled();
        expect(install).not.toHaveBeenCalled();
        expect(events).toEqual([]);
    });

    it("never installs into the copy Steam installed", async () => {
        const steamCopy = { ...VERSION, steam: true } as BSVersion;
        await expect(service.prepareLaunch(steamCopy, instance, [], e => events.push(e))).resolves.toBeUndefined();
        expect(install).not.toHaveBeenCalled();
        expect(events).toEqual([]);
    });

    it("launches x64 when the install fails", async () => {
        await installedAs("bs-arm64-v0.4.0");
        installFails = true;
        await expect(prepare()).resolves.toBeUndefined();
        expect(events).toEqual([
            { type: BSLaunchEvent.BS_ARM64_PREPARING },
            { type: BSLaunchWarning.BS_ARM64_FALLBACK, data: BsArm64InstallerErrorCode.DOWNLOAD_FAILED },
        ]);
        expect(uninstall).toHaveBeenCalledWith(VERSION, { keepChoice: true });
    });

    it("launches x64 offline on a first launch whose install couldn't download anything", async () => {
        installFails = true;
        await expect(prepare()).resolves.toBeUndefined();
        expect(events.map(e => e.type)).toEqual([BSLaunchEvent.BS_ARM64_PREPARING, BSLaunchWarning.BS_ARM64_FALLBACK]);
        // The install never touched the instance: nothing to restore
        expect(uninstall).not.toHaveBeenCalled();
    });

    it("launches x64 when the native launch can't be planned", async () => {
        await installedAs("bs-arm64-v0.4.1");
        planFails = true;
        await expect(prepare()).resolves.toBeUndefined();
        expect(events).toEqual([{ type: BSLaunchWarning.BS_ARM64_FALLBACK, data: BsArm64InstallerErrorCode.PROTON_CHANGED }]);
        expect(uninstall).toHaveBeenCalledWith(VERSION, { keepChoice: true });
    });

    it("puts the x64 files back when the user chose x64", async () => {
        await installedAs("bs-arm64-v0.4.1");
        await fs.writeJson(path.join(instance, ".bsm-arm64.json"), { native: false });
        await expect(prepare()).resolves.toBeUndefined();
        expect(await fs.pathExists(releaseFile())).toBe(false);
    });

    it("installs the native build on the first launch of a supported version", async () => {
        await expect(prepare()).resolves.toBe(PLAN);
        expect(events).toEqual([{ type: BSLaunchEvent.BS_ARM64_PREPARING }]);
    });

    it("launches an unsupported version as x64 without a word", async () => {
        await expect(service.prepareLaunch({ BSVersion: "1.46.0" } as BSVersion, instance, [], e => events.push(e))).resolves.toBeUndefined();
        expect(install).not.toHaveBeenCalled();
        expect(uninstall).not.toHaveBeenCalled();
        expect(events).toEqual([]);
    });

    it("leaves a version the user set to x64 alone", async () => {
        await fs.writeJson(path.join(instance, ".bsm-arm64.json"), { native: false });
        await expect(prepare()).resolves.toBeUndefined();
        expect(install).not.toHaveBeenCalled();
    });

    it("does nothing off ARM64 Linux", async () => {
        await installedAs("bs-arm64-v0.4.1");
        jest.spyOn(service as any, "isLinuxArm64").mockReturnValue(false);
        await expect(prepare()).resolves.toBeUndefined();
        expect(events).toEqual([]);
    });
});

describe("installs and uninstalls", () => {
    it("run one at a time, also after one failed", async () => {
        (BsArm64Service as unknown as { instance?: BsArm64Service }).instance = undefined;
        const service = BsArm64Service.getInstance() as unknown as { oneAtATime<T>(change: () => Promise<T>): Promise<T> };
        const order: string[] = [];
        let finishFirst!: () => void;
        const first = service.oneAtATime(async () => {
            order.push("first start");
            await new Promise<void>(resolve => { finishFirst = resolve; });
            order.push("first end");
            throw new Error("failed");
        });
        const second = service.oneAtATime(async () => { order.push("second start"); });
        await new Promise(resolve => { setTimeout(resolve, 10); });
        expect(order).toEqual(["first start"]);
        finishFirst();
        await expect(first).rejects.toThrow("failed");
        await second;
        expect(order).toEqual(["first start", "first end", "second start"]);
    });
});

describe("cache leftovers", () => {
    it("are removed before an install: partial downloads and staging folders only", async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), "bsm-arm64-cache-"));
        try {
            (BsArm64Service as unknown as { instance?: BsArm64Service }).instance = undefined;
            const service = BsArm64Service.getInstance() as unknown as Record<string, unknown> & { removeCacheLeftovers(): Promise<void> };
            service.installLocation = { cachePath: () => root };
            const cache = path.join(root, "bs-arm64");
            await fs.outputFile(path.join(cache, "bs-arm64-0.5.0.tar.gz.1234.part"), "partial");
            await fs.outputFile(path.join(cache, "bs-arm64-0.5.0.1234.tmp", "runtime.json"), "{}");
            await fs.outputFile(path.join(cache, "downloads", "5678.part"), "partial");
            await fs.outputFile(path.join(cache, "bs-arm64-0.5.0-proton-11.0-3", "runtime.json"), "{}");
            await fs.outputFile(path.join(cache, "bs-arm64-releases.json"), "[]");

            await service.removeCacheLeftovers();

            expect((await fs.readdir(cache)).sort()).toEqual(["bs-arm64-0.5.0-proton-11.0-3", "bs-arm64-releases.json", "downloads"]);
            expect(await fs.readdir(path.join(cache, "downloads"))).toEqual([]);
        } finally {
            await fs.remove(root);
        }
    });
});

describe("pickArm64ProtonFolder", () => {
    const catalog = [release("0.5.0", { "proton-11.0-3": asset("0.5.0", "proton-11.0-3") })];
    const experimental = { folder: "/s/common/Proton Experimental (ARM64)", build: "proton-experimental-arm64" };
    const older = { folder: "/s/common/Proton 10.0 (ARM64)", build: "proton-10.0-3-arm64" };
    const supported = { folder: "/s/common/Proton 11.0 (ARM64)", build: "proton-11.0-3-arm64" };

    it("prefers a Proton a release supports", () => {
        expect(pickArm64ProtonFolder([experimental, older, supported], catalog)).toBe(supported.folder);
    });

    it("prefers a stable Proton over Experimental otherwise", () => {
        expect(pickArm64ProtonFolder([experimental, older], catalog)).toBe(older.folder);
        expect(pickArm64ProtonFolder([experimental], catalog)).toBe(experimental.folder);
    });

    it("finds nothing without candidates", () => {
        expect(pickArm64ProtonFolder([], catalog)).toBeUndefined();
    });
});
