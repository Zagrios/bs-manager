import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import { BsArm64ErrorCode } from "main/services/bs-arm64/bs-arm64-error";
import {
    fetchUnityParts, FetchUnityOptions, legacyBsArm64CacheDir, OPENXR_MEMBER, PLAYER_FILES, PLAYER_VARIATION,
    unityOpenXrPackageUrl, unityPlayerPackageUrl,
} from "main/services/bs-arm64/unity-fetch";
import { patchUnityOpenXr } from "main/services/bs-arm64/openxr-patch";
import { BsArm64Device, openxrDll, OPENXR_VERSION, sha256, testManifest, tgz, UNITY_PLAYER, UNITY_VERSION, unityPkg, write } from "../bs-arm64-fixture";

describe("Unity player and OpenXR fetch", () => {
    let device: BsArm64Device;
    let player: string;
    let openxr: string;
    let uwp: string;
    let pkg: string;
    let xrPkg: string;
    const members = Object.fromEntries(PLAYER_FILES.map(name => [`./${PLAYER_VARIATION}/${name}`, UNITY_PLAYER[name]]));
    const { unity } = testManifest();

    beforeEach(() => {
        device = new BsArm64Device();
        player = path.join(device.cache, `unity-${UNITY_VERSION}`);
        openxr = path.join(device.cache, `unity-openxr-${OPENXR_VERSION}/UnityOpenXR.dll`);
        uwp = path.join(device.cache, `unity-openxr-${OPENXR_VERSION}/UnityOpenXR.uwp.dll`);
        rmSync(player, { recursive: true });
        unlinkSync(uwp);
        pkg = path.join(device.root, "downloads/Unity package.pkg");
        xrPkg = path.join(device.root, "downloads/OpenXR package.tgz");
        write(pkg, unityPkg(members));
        write(xrPkg, tgz({ "package/package.json": "{}", [OPENXR_MEMBER]: openxrDll() }));
    });
    afterEach(() => device.cleanup());

    const options = (overrides: Partial<FetchUnityOptions> = {}): FetchUnityOptions => ({
        cacheDir: device.cache, unity, download: device.download, unitySource: pkg, openxrSource: xrPkg, ...overrides,
    });

    const expectCached = () => {
        for (const name of PLAYER_FILES) {
            expect(readFileSync(path.join(player, PLAYER_VARIATION, name), "utf8")).toBe(UNITY_PLAYER[name]);
        }
        const dll = readFileSync(openxr, "latin1");
        expect(dll).toContain("kernel32.dll");
        expect(dll).not.toContain("LoadPackagedLibrary");
        expect(readFileSync(uwp)).toEqual(openxrDll());
    };

    const cachedPlayerFile = (name: string) => path.join(player, PLAYER_VARIATION, name);

    const expectNothingCached = () => {
        expect(existsSync(player)).toBe(false);
        expect(existsSync(`${player}.tmp`)).toBe(false);
    };

    it("pins the files the fixture's fake player and OpenXR package hold", () => {
        expect(Object.keys(unity.playerSha256).sort()).toEqual([...PLAYER_FILES].sort());
        expect(unity.openxrSha256).toBe(sha256(openxrDll()));
        expect(sha256(patchUnityOpenXr(openxrDll()))).not.toBe(unity.openxrSha256);
    });

    it("uses Unity's URLs by default", () => {
        expect(unityPlayerPackageUrl(unity)).toBe("https://download.unity3d.com/download_unity/157d81624ddf/MacEditorTargetInstaller/UnitySetup-Windows-Mono-Support-for-Editor-6000.0.40f1.pkg");
        expect(unityOpenXrPackageUrl("1.14.3")).toBe("https://download.packages.unity.com/com.unity.xr.openxr/-/com.unity.xr.openxr-1.14.3.tgz");
        expect(legacyBsArm64CacheDir({ XDG_CACHE_HOME: "/x" })).toBe("/x/bs-arm64");
    });

    it("extracts and patches local packages into the cache, and never removes them", async () => {
        const fetched = await fetchUnityParts(options());
        expect(fetched).toEqual({ playerDir: path.join(player, PLAYER_VARIATION), openxrDll: openxr });
        expectCached();
        expect(existsSync(pkg) && existsSync(xrPkg)).toBe(true);
    });

    it("downloads URLs into a temporary file and removes it", async () => {
        const urls: string[] = [];
        const progress: string[] = [];
        const download = async (url: string, dest: string, onProgress?: (done: number, total: number) => void) => {
            urls.push(url);
            copyFileSync(url.endsWith(".pkg") ? pkg : xrPkg, dest);
            onProgress?.(1, 1);
        };
        await fetchUnityParts(options({ unitySource: undefined, openxrSource: undefined, download, onProgress: step => progress.push(step) }));
        expect(urls).toEqual([unityPlayerPackageUrl(unity), unityOpenXrPackageUrl(OPENXR_VERSION)]);
        expect(progress).toEqual(expect.arrayContaining(["unity-download", "unity-extract", "openxr-download"]));
        expectCached();
        expect(readdirSync(path.join(device.cache, "downloads"))).toEqual([]);
    });

    it("reuses the cache without opening the sources", async () => {
        await fetchUnityParts(options());
        unlinkSync(pkg);
        unlinkSync(xrPkg);
        await fetchUnityParts(options());
        expect(existsSync(pkg) || existsSync(xrPkg)).toBe(false);
        expectCached();
    });

    it("patches the cached DLL again on every fetch", async () => {
        await fetchUnityParts(options());
        write(openxr, "patched DLL changed");
        unlinkSync(xrPkg);
        await fetchUnityParts(options());
        expectCached();
        expect(readFileSync(openxr)).toEqual(patchUnityOpenXr(openxrDll()));
    });

    it("extracts a cached player again when one of its files doesn't match its pin", async () => {
        await fetchUnityParts(options());
        write(cachedPlayerFile("UnityPlayer.dll"), "tampered");
        const logs: string[] = [];
        await fetchUnityParts(options({ log: m => logs.push(m) }));
        expectCached();
        expect(logs).toContain(`cached Unity ${UNITY_VERSION} player discarded: UnityPlayer.dll missing or checksum mismatch`);

        unlinkSync(pkg);
        write(cachedPlayerFile(PLAYER_FILES[3]), "tampered");
        await expect(fetchUnityParts(options())).rejects.toMatchObject({ code: BsArm64ErrorCode.DOWNLOAD_FAILED, message: expect.stringContaining(pkg) });
        expectNothingCached();
    });

    it("refuses a package whose player doesn't match the pins, caching nothing", async () => {
        write(pkg, unityPkg({ ...members, [`./${PLAYER_VARIATION}/UnityCrashHandler64.exe`]: "other build" }));
        await expect(fetchUnityParts(options())).rejects.toMatchObject({
            code: BsArm64ErrorCode.DOWNLOAD_FAILED,
            message: expect.stringMatching(/^checksum mismatch: UnityCrashHandler64\.exe from /),
        });
        expectNothingCached();
    });

    it("downloads the OpenXR package again when the cached DLL doesn't match its pin", async () => {
        await fetchUnityParts(options());
        write(uwp, patchUnityOpenXr(openxrDll()));
        await fetchUnityParts(options());
        expect(readFileSync(uwp)).toEqual(openxrDll());

        // A cache from before the pins holds only the patched DLL
        unlinkSync(uwp);
        write(openxr, patchUnityOpenXr(openxrDll()));
        await fetchUnityParts(options());
        expectCached();
    });

    it("refuses an OpenXR package whose DLL doesn't match the pin, caching nothing", async () => {
        write(xrPkg, tgz({ [OPENXR_MEMBER]: openxrDll({ extraImport: true }) }));
        await expect(fetchUnityParts(options())).rejects.toMatchObject({
            code: BsArm64ErrorCode.DOWNLOAD_FAILED, message: expect.stringContaining(`checksum mismatch: ${OPENXR_MEMBER} from ${xrPkg}`),
        });
        expect(existsSync(uwp) || existsSync(openxr)).toBe(false);
    });

    it("reuses the player from bs-arm64's cache, not its patched OpenXR plugin", async () => {
        const legacy = path.join(device.root, "legacy-cache");
        await fetchUnityParts(options({ cacheDir: legacy }));
        const logs: string[] = [];
        await expect(fetchUnityParts(options({ unitySource: "/missing.pkg", openxrSource: "/missing.tgz", reuseCacheDirs: [legacy], log: m => logs.push(m) })))
            .rejects.toMatchObject({ code: BsArm64ErrorCode.DOWNLOAD_FAILED, message: expect.stringContaining("/missing.tgz") });
        expect(logs.filter(m => m.includes("reused"))).toEqual([`Unity ${UNITY_VERSION} Windows ARM64 player reused from bs-arm64's cache`]);
        expect(existsSync(uwp) || existsSync(openxr)).toBe(false);
        await fetchUnityParts(options({ unitySource: "/missing.pkg" }));
        expectCached();
    });

    it("doesn't reuse a player from bs-arm64's cache that doesn't match the pins", async () => {
        const legacy = path.join(device.root, "legacy-cache");
        await fetchUnityParts(options({ cacheDir: legacy }));
        write(path.join(legacy, `unity-${UNITY_VERSION}`, PLAYER_VARIATION, "WindowsPlayer.exe"), "tampered");
        const logs: string[] = [];
        await expect(fetchUnityParts(options({ unitySource: "/missing.pkg", reuseCacheDirs: [legacy], log: m => logs.push(m) })))
            .rejects.toMatchObject({ code: BsArm64ErrorCode.DOWNLOAD_FAILED, message: expect.stringContaining("/missing.pkg") });
        expectNothingCached();
        expect(logs).toContain(`Unity ${UNITY_VERSION} player in ${legacy} not reused: checksum mismatch for WindowsPlayer.exe`);
        await fetchUnityParts(options({ reuseCacheDirs: [legacy] }));
        expectCached();
    });

    it("reports a failed download with the URL, without caching", async () => {
        const download = async () => { throw new Error("HTTP 404"); };
        await expect(fetchUnityParts(options({ unitySource: "https://example.invalid/u.pkg", download })))
            .rejects.toMatchObject({ code: BsArm64ErrorCode.DOWNLOAD_FAILED, message: "downloading https://example.invalid/u.pkg failed: HTTP 404" });
        expect(existsSync(player)).toBe(false);
        expect(readdirSync(path.join(device.cache, "downloads"))).toEqual([]);
    });

    it("reports a missing local package", async () => {
        unlinkSync(pkg);
        await expect(fetchUnityParts(options())).rejects.toMatchObject({ code: BsArm64ErrorCode.DOWNLOAD_FAILED, message: expect.stringContaining(pkg) });
        expect(existsSync(player)).toBe(false);
    });

    it.each([["not a package".repeat(4)], ["short"]])("reports an invalid package (%s) without caching", async data => {
        write(pkg, data);
        await expect(fetchUnityParts(options())).rejects.toMatchObject({ code: BsArm64ErrorCode.DOWNLOAD_FAILED, message: expect.stringContaining("reading") });
        expect(existsSync(player)).toBe(false);
        expect(existsSync(`${player}.tmp`)).toBe(false);
    });

    it("reports an incomplete package and can be retried", async () => {
        const missing = `./${PLAYER_VARIATION}/${PLAYER_FILES[3]}`;
        const { [missing]: content, ...rest } = members;
        write(pkg, unityPkg(rest));
        await expect(fetchUnityParts(options())).rejects.toMatchObject({ code: BsArm64ErrorCode.DOWNLOAD_FAILED, message: expect.stringContaining(PLAYER_FILES[3]) });
        expect(existsSync(player)).toBe(false);
        write(pkg, unityPkg({ ...rest, [missing]: content }));
        await fetchUnityParts(options());
        expectCached();
    });

    it("reports OpenXR package problems without caching", async () => {
        write(xrPkg, "invalid archive");
        await expect(fetchUnityParts(options())).rejects.toMatchObject({ code: BsArm64ErrorCode.DOWNLOAD_FAILED });
        write(xrPkg, tgz({ "package/wrong.dll": "x" }));
        await expect(fetchUnityParts(options())).rejects.toMatchObject({ message: expect.stringContaining(OPENXR_MEMBER) });
        write(xrPkg, tgz({ [OPENXR_MEMBER]: "not a DLL" }));
        await expect(fetchUnityParts(options({ unity: { ...unity, openxrSha256: sha256("not a DLL") } })))
            .rejects.toMatchObject({ message: expect.stringContaining("patching UnityOpenXR.dll") });
        expect(existsSync(openxr)).toBe(false);
    });
});
