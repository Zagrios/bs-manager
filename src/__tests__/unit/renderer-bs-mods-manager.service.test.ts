import { of } from "rxjs";
import { ModsGridStatus } from "shared/models/mods/mod-ipc.model";

const mockSendV2 = jest.fn();

jest.mock("renderer", () => ({ logRenderError: jest.fn() }));
jest.mock("renderer/services/ipc.service", () => ({ IpcService: { getInstance: () => ({ sendV2: mockSendV2 }) } }));
jest.mock("renderer/services/progress-bar.service", () => ({ ProgressBarService: { getInstance: jest.fn() } }));
jest.mock("renderer/services/notification.service", () => ({ NotificationService: { getInstance: jest.fn() } }));

const { BsModsManagerService } = require("renderer/services/bs-mods-manager.service") as typeof import("renderer/services/bs-mods-manager.service");

describe("renderer BsModsManagerService.getModsGridStatus", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        (BsModsManagerService as unknown as { instance?: unknown }).instance = undefined;
        Object.defineProperty(global, "window", { configurable: true, value: { electron: { platform: "linux" } } });
    });

    it("lets Linux users install mods before the game ever ran (no Wine prefix needed)", async () => {
        mockSendV2.mockReturnValue(of(true));
        await expect(BsModsManagerService.getInstance().getModsGridStatus()).resolves.toBe(ModsGridStatus.OK);
        expect(mockSendV2).toHaveBeenCalledWith("bs-mods.beatmods-up");
        expect(mockSendV2).not.toHaveBeenCalledWith("linux.get-wine-prefix-path");
    });

    it("still reports BeatMods being down", async () => {
        mockSendV2.mockReturnValue(of(false));
        await expect(BsModsManagerService.getInstance().getModsGridStatus()).resolves.toBe(ModsGridStatus.BEATMODS_DOWN);
    });
});
