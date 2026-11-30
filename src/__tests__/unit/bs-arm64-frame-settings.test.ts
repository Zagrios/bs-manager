import os from "node:os";
import path from "node:path";
import fs from "fs-extra";
import { BEAT_SABER_SETTINGS_DIR, setFramePerformanceSettings, withAdaptiveSfx, withScreenDistortion } from "main/services/bs-arm64/frame-performance-settings";

describe("withAdaptiveSfx", () => {
    it("sets adaptiveSfx for every local player and keeps everything else", () => {
        const data = { localPlayers: [{ playerName: "a", playerSpecificSettings: { adaptiveSfx: true, sfxVolume: 0.7 } }, { playerSpecificSettings: {} }], guestPlayers: [] as unknown[], version: "2.0.27" };
        const result = JSON.parse(withAdaptiveSfx(JSON.stringify(data), false));
        expect(result.localPlayers[0].playerSpecificSettings).toEqual({ adaptiveSfx: false, sfxVolume: 0.7 });
        expect(result.localPlayers[1].playerSpecificSettings).toEqual({ adaptiveSfx: false });
        expect(result.localPlayers[0].playerName).toBe("a");
        expect(result.version).toBe("2.0.27");
    });

    it("writes compact JSON on one line, like the game", () => {
        expect(withAdaptiveSfx('{"localPlayers": []}', true)).toBe('{"localPlayers":[]}');
    });
});

describe("withScreenDistortion", () => {
    it("replaces the line and keeps the other lines and CRLF endings", () => {
        const ini = "# BeatSaber.Settings (local only)\r\nquality.mirror=high\r\nquality.screen_displacement_fx=true\r\nquality.smoke_graphics=true\r\n";
        expect(withScreenDistortion(ini, false)).toBe(ini.replace("screen_displacement_fx=true", "screen_displacement_fx=false"));
    });

    it("adds the line when the file doesn't have it", () => {
        expect(withScreenDistortion("quality.mirror=high\r\n", false)).toBe("quality.mirror=high\r\nquality.screen_displacement_fx=false\r\n");
        expect(withScreenDistortion("quality.mirror=high", true)).toBe("quality.mirror=high\nquality.screen_displacement_fx=true\n");
    });
});

describe("setFramePerformanceSettings", () => {
    let compatdata: string;
    const dir = () => path.join(compatdata, BEAT_SABER_SETTINGS_DIR);

    beforeEach(async () => {
        compatdata = await fs.mkdtemp(path.join(os.tmpdir(), "bsm-frame-settings-"));
    });

    afterEach(async () => {
        await fs.remove(compatdata);
    });

    it("turns both settings off, and back on", async () => {
        await fs.outputFile(path.join(dir(), "PlayerData.dat"), JSON.stringify({ localPlayers: [{ playerSpecificSettings: { adaptiveSfx: true } }] }));
        await fs.outputFile(path.join(dir(), "settings.ini"), "quality.screen_displacement_fx=true\r\n");

        await expect(setFramePerformanceSettings(compatdata, true)).resolves.toEqual({ playerData: true, settings: true });
        expect((await fs.readJson(path.join(dir(), "PlayerData.dat"))).localPlayers[0].playerSpecificSettings.adaptiveSfx).toBe(false);
        expect(await fs.readFile(path.join(dir(), "settings.ini"), "utf8")).toBe("quality.screen_displacement_fx=false\r\n");

        await setFramePerformanceSettings(compatdata, false);
        expect((await fs.readJson(path.join(dir(), "PlayerData.dat"))).localPlayers[0].playerSpecificSettings.adaptiveSfx).toBe(true);
        expect(await fs.readFile(path.join(dir(), "settings.ini"), "utf8")).toBe("quality.screen_displacement_fx=true\r\n");
        // No temporary files left behind
        expect((await fs.readdir(dir())).sort()).toEqual(["PlayerData.dat", "settings.ini"]);
    });

    it("leaves files alone that the game hasn't created yet", async () => {
        await expect(setFramePerformanceSettings(compatdata, true)).resolves.toEqual({ playerData: false, settings: false });
        expect(await fs.pathExists(dir())).toBe(false);
    });
});
