import { getLocalModVersion } from "main/helpers/mods.helpers";
import path from "path";

const TEST_FOLDER = path.resolve(__dirname, "..", "assets", "dll");
const ZIP_FOLDER = path.resolve(__dirname, "..", "assets", "zip");

describe("Test local mods detection", () => {

    test("getLocalModVersion of BSML.dll", async () => {
        const filepath = path.join(TEST_FOLDER, "BSML.dll");
        const version = await getLocalModVersion(TEST_FOLDER, filepath, "dummy-hash");

        expect(version).toBeTruthy();
        expect(version.isLocal).toBe(true);
        expect(version.localName).toBe("BeatSaberMarkupLanguage");
        expect(version.modVersion).toBeTruthy();
        expect(version.modId).toBeLessThan(0);
        expect(version.contentHashes).toEqual([{ path: "BSML.dll", hash: "dummy-hash" }]);
    });

    test("getLocalModVersion returns null for files without embedded manifest", async () => {
        const filepath = path.join(ZIP_FOLDER, "standard.zip");
        const version = await getLocalModVersion(ZIP_FOLDER, filepath, "dummy-hash");

        expect(version).toBeNull();
    });

    test("getLocalModVersion computes paths relative to the version folder", async () => {
        const versionFolder = path.resolve(TEST_FOLDER, "..");
        const filepath = path.join(TEST_FOLDER, "SongCore.dll");
        const version = await getLocalModVersion(versionFolder, filepath, "dummy-hash");

        expect(version).toBeTruthy();
        expect(version.contentHashes).toEqual([{ path: "dll/SongCore.dll", hash: "dummy-hash" }]);
    });

});
