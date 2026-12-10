import { execFileSync } from "child_process";
import fs from "fs-extra";
import os from "os";
import path from "path";

jest.mock("electron", () => ({
    app: {
        getPath: jest.fn((name: string) => name === "exe"
            ? process.env.BS_MANAGER_TEST_EXECUTABLE
            : process.env.BS_MANAGER_TEST_HOME),
    },
}));

jest.mock("electron-log", () => ({
    info: jest.fn(),
    debug: jest.fn(),
    error: jest.fn(),
}));

describe("Linux protocol handler registration with gio", () => {
    let tempHome: string;
    let originalEnvironment: Record<string, string | undefined>;
    let service: { registerDeepLink: (protocol: string) => boolean; unRegisterDeepLink: (protocol: string) => boolean };

    const gioMimeOutput = () => execFileSync("gio", ["mime", "x-scheme-handler/beatsaver"], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
    });

    beforeAll(() => {
        originalEnvironment = {
            XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
            XDG_DATA_HOME: process.env.XDG_DATA_HOME,
            XDG_DATA_DIRS: process.env.XDG_DATA_DIRS,
            container: process.env.container,
            BS_MANAGER_TEST_EXECUTABLE: process.env.BS_MANAGER_TEST_EXECUTABLE,
            BS_MANAGER_TEST_HOME: process.env.BS_MANAGER_TEST_HOME,
        };
        tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "bs-manager-gio-test-"));
        process.env.XDG_CONFIG_HOME = path.join(tempHome, "config");
        process.env.XDG_DATA_HOME = path.join(tempHome, "data");
        process.env.XDG_DATA_DIRS = path.join(tempHome, "system");
        process.env.container = "";
        process.env.BS_MANAGER_TEST_EXECUTABLE = path.join(tempHome, "bs-manager");
        process.env.BS_MANAGER_TEST_HOME = tempHome;

        const applicationsDirectory = path.join(process.env.XDG_DATA_DIRS, "applications");
        fs.ensureDirSync(applicationsDirectory);
        fs.writeFileSync(path.join(applicationsDirectory, "bs-manager.desktop"), [
            "[Desktop Entry]",
            "Name=BSManager test fixture",
            "Exec=/bin/true %U",
            "Terminal=false",
            "Type=Application",
            "MimeType=x-scheme-handler/beatsaver;",
            "",
        ].join("\n"));

        const { DeepLinkService } = require("main/services/deep-link.service");
        service = DeepLinkService.getInstance();
    });

    afterAll(() => {
        fs.removeSync(tempHome);
        Object.entries(originalEnvironment).forEach(([name, value]) => {
            if (value === undefined) { delete process.env[name]; }
            else { process.env[name] = value; }
        });
    });

    it("registers and removes the packaged handler without touching user config", () => {
        expect(service.registerDeepLink("beatsaver")).toBe(true);
        const onOutput = gioMimeOutput();
        process.stdout.write(`gio mime after ON:\n${onOutput.trim()}\n`);
        expect(onOutput).toContain("Default application for “x-scheme-handler/beatsaver”: bs-manager.desktop");

        expect(service.unRegisterDeepLink("beatsaver")).toBe(true);
        const offOutput = gioMimeOutput();
        process.stdout.write(`gio mime after OFF:\n${offOutput.trim()}\n`);
        expect(offOutput).toMatch(/No default applications/i);
        expect(fs.readFileSync(path.join(tempHome, "config", "mimeapps.list"), "utf8"))
            .toContain(`[Removed Associations]\nx-scheme-handler/beatsaver=bs-manager.desktop;`);
    });
});
