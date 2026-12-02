import fs from "fs-extra";
import { app } from "electron";
import {
    DeepLinkService,
    getMimeAppsListPath,
    isDefaultSchemeHandler,
    removeDefaultSchemeHandler,
    setDefaultSchemeHandler,
} from "main/services/deep-link.service";

jest.mock("electron", () => ({
    app: {
        getPath: jest.fn(() => "/tmp/bs-manager-test"),
        setAsDefaultProtocolClient: jest.fn(() => true),
        removeAsDefaultProtocolClient: jest.fn(() => true),
        isDefaultProtocolClient: jest.fn(() => true),
    },
}));

jest.mock("electron-log", () => ({
    info: jest.fn(),
    debug: jest.fn(),
    error: jest.fn(),
}));

jest.mock("fs-extra", () => ({
    __esModule: true,
    default: {
        existsSync: jest.fn(),
        readFileSync: jest.fn(),
        writeFileSync: jest.fn(),
        ensureDirSync: jest.fn(),
    },
}));

const fsMock = fs as unknown as {
    existsSync: jest.Mock;
    readFileSync: jest.Mock;
    writeFileSync: jest.Mock;
    ensureDirSync: jest.Mock;
};

const appMock = app as unknown as {
    setAsDefaultProtocolClient: jest.Mock;
    removeAsDefaultProtocolClient: jest.Mock;
    isDefaultProtocolClient: jest.Mock;
};

const DESKTOP_FILE = "bs-manager.desktop";

describe("mimeapps.list scheme handler helpers", () => {
    it("adds the scheme handler to an empty mimeapps.list", () => {
        const result = setDefaultSchemeHandler("", "beatsaver", DESKTOP_FILE);
        expect(result).toBe(`[Default Applications]\nx-scheme-handler/beatsaver=${DESKTOP_FILE};\n`);
        expect(isDefaultSchemeHandler(result, "beatsaver", DESKTOP_FILE)).toBe(true);
    });

    it("appends the section when missing and preserves other content", () => {
        const content = "[Added Associations]\napplication/pdf=pdf.desktop\n";
        const result = setDefaultSchemeHandler(content, "bsmanager", DESKTOP_FILE);
        expect(result).toContain("[Added Associations]\napplication/pdf=pdf.desktop");
        expect(result).toContain(`[Default Applications]\nx-scheme-handler/bsmanager=${DESKTOP_FILE};`);
        expect(isDefaultSchemeHandler(result, "bsmanager", DESKTOP_FILE)).toBe(true);
    });

    it("replaces an existing entry for the same scheme without touching other schemes", () => {
        const content = [
            "[Default Applications]",
            "x-scheme-handler/beatsaver=other.desktop",
            "x-scheme-handler/web+bsmap=other.desktop",
            "",
        ].join("\n");
        const result = setDefaultSchemeHandler(content, "beatsaver", DESKTOP_FILE);
        expect(result).toContain(`x-scheme-handler/beatsaver=${DESKTOP_FILE};`);
        expect(result).toContain("x-scheme-handler/web+bsmap=other.desktop");
        expect(isDefaultSchemeHandler(result, "beatsaver", DESKTOP_FILE)).toBe(true);
        expect(isDefaultSchemeHandler(result, "web+bsmap", DESKTOP_FILE)).toBe(false);
    });

    it("does not match entries outside the [Default Applications] section", () => {
        const content = `[Added Associations]\nx-scheme-handler/beatsaver=${DESKTOP_FILE}\n`;
        expect(isDefaultSchemeHandler(content, "beatsaver", DESKTOP_FILE)).toBe(false);
    });

    it("only treats the first desktop file of the entry as the default", () => {
        const content = `[Default Applications]\nx-scheme-handler/beatsaver=other.desktop;${DESKTOP_FILE}\n`;
        expect(isDefaultSchemeHandler(content, "beatsaver", DESKTOP_FILE)).toBe(false);
    });

    it("removes only the targeted scheme handler", () => {
        const content = [
            "[Default Applications]",
            `x-scheme-handler/beatsaver=${DESKTOP_FILE}`,
            `x-scheme-handler/bsmanager=${DESKTOP_FILE}`,
            "",
        ].join("\n");
        const result = removeDefaultSchemeHandler(content, "beatsaver");
        expect(result).not.toContain("x-scheme-handler/beatsaver");
        expect(result).toContain(`x-scheme-handler/bsmanager=${DESKTOP_FILE}`);
        expect(isDefaultSchemeHandler(result, "beatsaver", DESKTOP_FILE)).toBe(false);
    });

    it("keeps entries of other sections when removing", () => {
        const content = `[Default Applications]\nx-scheme-handler/beatsaver=${DESKTOP_FILE}\n\n[Added Associations]\nx-scheme-handler/beatsaver=${DESKTOP_FILE}\n`;
        const result = removeDefaultSchemeHandler(content, "beatsaver");
        expect(result).toContain("[Added Associations]");
        expect(isDefaultSchemeHandler(result, "beatsaver", DESKTOP_FILE)).toBe(false);
    });
});

describe("DeepLinkService", () => {
    const originalPlatform = process.platform;

    const setPlatform = (platform: string) => {
        Object.defineProperty(process, "platform", { value: platform, configurable: true });
    };

    let fileStore: Record<string, string>;

    beforeEach(() => {
        jest.clearAllMocks();
        process.env.XDG_CONFIG_HOME = "/tmp/bs-manager-test-config";
        process.env.XDG_DATA_HOME = "/tmp/bs-manager-test-data";
        process.env.XDG_DATA_DIRS = "/usr/local/share:/usr/share";
        fileStore = {};
        fsMock.existsSync.mockImplementation((p: string) => p in fileStore);
        fsMock.readFileSync.mockImplementation((p: string) => fileStore[p] ?? "");
        fsMock.writeFileSync.mockImplementation((p: string, content: string) => { fileStore[p] = content; });
        fsMock.ensureDirSync.mockImplementation(() => undefined);
    });

    afterEach(() => {
        setPlatform(originalPlatform);
        delete process.env.XDG_CONFIG_HOME;
        delete process.env.XDG_DATA_HOME;
        delete process.env.XDG_DATA_DIRS;
    });

    const getService = () => DeepLinkService.getInstance();

    describe("on Linux (non-Flatpak)", () => {
        beforeEach(() => {
            setPlatform("linux");
        });

        it("resolves the mimeapps.list path from XDG_CONFIG_HOME", () => {
            expect(getMimeAppsListPath()).toBe("/tmp/bs-manager-test-config/mimeapps.list");
        });

        it("registers the protocol in mimeapps.list instead of calling Electron", () => {
            expect(getService().registerDeepLink("beatsaver")).toBe(true);
            expect(appMock.setAsDefaultProtocolClient).not.toHaveBeenCalled();
            expect(fsMock.writeFileSync).toHaveBeenCalledWith(
                "/tmp/bs-manager-test-data/applications/bs-manager.desktop",
                expect.stringContaining('Exec="/tmp/bs-manager-test" %U'),
            );
            expect(fsMock.writeFileSync).toHaveBeenCalledWith(
                "/tmp/bs-manager-test-config/mimeapps.list",
                `[Default Applications]\nx-scheme-handler/beatsaver=${DESKTOP_FILE};\n`,
            );
        });

        it("uses an installed desktop entry instead of creating a per-user copy", () => {
            fileStore["/usr/share/applications/bs-manager.desktop"] = "[Desktop Entry]";

            expect(getService().registerDeepLink("beatsaver")).toBe(true);
            expect(fsMock.writeFileSync).toHaveBeenCalledTimes(1);
            expect(fsMock.writeFileSync).toHaveBeenCalledWith(
                "/tmp/bs-manager-test-config/mimeapps.list",
                `[Default Applications]\nx-scheme-handler/beatsaver=${DESKTOP_FILE};\n`,
            );
        });

        it("reports registered state from mimeapps.list", () => {
            const mimeAppsPath = "/tmp/bs-manager-test-config/mimeapps.list";
            fileStore["/tmp/bs-manager-test-data/applications/bs-manager.desktop"] = "[Desktop Entry]";
            fileStore[mimeAppsPath] = `[Default Applications]\nx-scheme-handler/beatsaver=${DESKTOP_FILE}\n`;
            expect(getService().isDeepLinkRegistered("beatsaver")).toBe(true);
            expect(appMock.isDefaultProtocolClient).not.toHaveBeenCalled();

            fileStore[mimeAppsPath] = "[Default Applications]\nx-scheme-handler/beatsaver=other.desktop\n";
            expect(getService().isDeepLinkRegistered("beatsaver")).toBe(false);
        });

        it("unregisters the protocol by removing its mimeapps.list entry", () => {
            const mimeAppsPath = "/tmp/bs-manager-test-config/mimeapps.list";
            fileStore["/tmp/bs-manager-test-data/applications/bs-manager.desktop"] = "[Desktop Entry]";
            fileStore[mimeAppsPath] = `[Default Applications]\nx-scheme-handler/beatsaver=${DESKTOP_FILE}\nx-scheme-handler/bsmanager=${DESKTOP_FILE}\n`;
            expect(getService().unRegisterDeepLink("beatsaver")).toBe(true);
            expect(appMock.removeAsDefaultProtocolClient).not.toHaveBeenCalled();
            expect(fileStore[mimeAppsPath]).not.toContain("x-scheme-handler/beatsaver");
            expect(fileStore[mimeAppsPath]).toContain(`x-scheme-handler/bsmanager=${DESKTOP_FILE}`);
        });

        it("unregister succeeds when no mimeapps.list exists", () => {
            expect(getService().unRegisterDeepLink("beatsaver")).toBe(true);
            expect(fsMock.writeFileSync).not.toHaveBeenCalled();
        });

        it("returns false when registration fails", () => {
            fsMock.writeFileSync.mockImplementation(() => { throw new Error("EACCES"); });
            expect(getService().registerDeepLink("beatsaver")).toBe(false);
        });
    });

    describe("on Windows/macOS", () => {
        beforeEach(() => {
            setPlatform("win32");
        });

        it("keeps using the Electron APIs", () => {
            expect(getService().registerDeepLink("beatsaver")).toBe(true);
            expect(appMock.setAsDefaultProtocolClient).toHaveBeenCalledWith("beatsaver");
            expect(getService().isDeepLinkRegistered("beatsaver")).toBe(true);
            expect(appMock.isDefaultProtocolClient).toHaveBeenCalledWith("beatsaver");
            expect(getService().unRegisterDeepLink("beatsaver")).toBe(true);
            expect(appMock.removeAsDefaultProtocolClient).toHaveBeenCalledWith("beatsaver");
            expect(fsMock.writeFileSync).not.toHaveBeenCalled();
        });
    });
});
