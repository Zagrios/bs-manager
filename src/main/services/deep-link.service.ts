import { app } from "electron";
import path from "path";
import os from "node:os";
import fs from "fs-extra";
import { URL } from "url";
import log from "electron-log";
import { IS_FLATPAK } from "../constants";

// Installed Linux desktop filename (package.json "desktopName" + ".desktop", see electron-builder.config.js).
// Electron derives the name passed to xdg-settings from package.json "name" ("bs-manager", without ".desktop"),
// which makes app.setAsDefaultProtocolClient/isDefaultProtocolClient fail on Linux, so the XDG mimeapps.list
// standard is used directly instead.
const LINUX_DESKTOP_FILE_NAME = "bs-manager.desktop";
const LINUX_DESKTOP_FILE_ID = LINUX_DESKTOP_FILE_NAME;
const MIME_APPS_LIST_FILE = "mimeapps.list";
const DEFAULT_APPLICATIONS_SECTION = "[Default Applications]";
const SCHEME_HANDLER_PREFIX = "x-scheme-handler/";
const LINUX_PROTOCOLS = ["bsmanager", "beatsaver", "bsplaylist", "modelsaber", "web+bsmap"];

export function getMimeAppsListPath(): string {
    const configHome = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config");
    return path.join(configHome, MIME_APPS_LIST_FILE);
}

function schemeHandlerKey(protocol: string): string {
    return `${SCHEME_HANDLER_PREFIX}${protocol}`;
}

function getSchemeHandlerApplications(line: string, key: string): string[] {
    return line.slice(key.length + 1).split(";").map(application => application.trim()).filter(Boolean);
}

function getApplicationsDirectories(): string[] {
    const dataHome = process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), ".local", "share");
    const dataDirectories = process.env.XDG_DATA_DIRS?.trim() || "/usr/local/share:/usr/share";
    return [dataHome, ...dataDirectories.split(":").filter(Boolean)].map(directory => path.join(directory, "applications"));
}

function isSectionHeader(line: string): boolean {
    return line.startsWith("[") && line.endsWith("]");
}

export function setDefaultSchemeHandler(content: string, protocol: string, desktopFile: string): string {
    const key = schemeHandlerKey(protocol);
    const lines = content.length ? content.split("\n") : [];
    let sectionHeaderIndex = -1;
    let keyIndex = -1;
    let currentSection = "";

    lines.forEach((line, index) => {
        const trimmed = line.trim();
        if (isSectionHeader(trimmed)) {
            currentSection = trimmed;
            if (currentSection === DEFAULT_APPLICATIONS_SECTION) { sectionHeaderIndex = index; }
            return;
        }
        if (currentSection === DEFAULT_APPLICATIONS_SECTION && trimmed.startsWith(`${key}=`)) { keyIndex = index; }
    });

    const newLine = `${key}=${desktopFile};`;

    if (keyIndex >= 0) {
        lines[keyIndex] = newLine;
        return lines.join("\n");
    }

    if (sectionHeaderIndex >= 0) {
        lines.splice(sectionHeaderIndex + 1, 0, newLine);
        return lines.join("\n");
    }

    const base = content.length ? `${trimTrailingNewlines(content)}\n` : "";
    return `${base}${DEFAULT_APPLICATIONS_SECTION}\n${newLine}\n`;
}

export function removeDefaultSchemeHandler(content: string, protocol: string): string {
    const key = schemeHandlerKey(protocol);
    let currentSection = "";

    return content
        .split("\n")
        .filter(line => {
            const trimmed = line.trim();
            if (isSectionHeader(trimmed)) {
                currentSection = trimmed;
                return true;
            }
            if (currentSection !== DEFAULT_APPLICATIONS_SECTION || !trimmed.startsWith(`${key}=`)) { return true; }
            return getSchemeHandlerApplications(trimmed, key)[0] !== LINUX_DESKTOP_FILE_NAME;
        })
        .join("\n");
}

export function updateSchemeHandlerAssociation(
    content: string,
    section: string,
    protocol: string,
    desktopFile: string,
    add: boolean,
): string {
    const key = schemeHandlerKey(protocol);
    const lines = content.length ? content.split("\n") : [];
    let sectionHeaderIndex = -1;
    let keyIndex = -1;
    let currentSection = "";

    lines.forEach((line, index) => {
        const trimmed = line.trim();
        if (isSectionHeader(trimmed)) {
            currentSection = trimmed;
            if (currentSection === section) { sectionHeaderIndex = index; }
            return;
        }
        if (currentSection === section && trimmed.startsWith(`${key}=`)) { keyIndex = index; }
    });

    if (keyIndex >= 0) {
        const applications = getSchemeHandlerApplications(lines[keyIndex].trim(), key);
        const updatedApplications = add
            ? Array.from(new Set([...applications, desktopFile]))
            : applications.filter(application => application !== desktopFile);
        if (updatedApplications.length === 0) {
            lines.splice(keyIndex, 1);
        } else {
            lines[keyIndex] = `${key}=${updatedApplications.join(";")};`;
        }
        return lines.join("\n");
    }

    if (!add) { return content; }
    const association = `${key}=${desktopFile};`;
    if (sectionHeaderIndex >= 0) {
        lines.splice(sectionHeaderIndex + 1, 0, association);
        return lines.join("\n");
    }

    const base = content.length ? `${trimTrailingNewlines(content)}\n` : "";
    return `${base}${section}\n${association}\n`;
}

function trimTrailingNewlines(content: string): string {
    let end = content.length;
    while (end > 0 && content[end - 1] === "\n") { end--; }
    return content.slice(0, end);
}

export function isSchemeHandlerAssociationRemoved(content: string, protocol: string, desktopFile: string): boolean {
    const key = schemeHandlerKey(protocol);
    let currentSection = "";

    return content.split("\n").some(line => {
        const trimmed = line.trim();
        if (isSectionHeader(trimmed)) {
            currentSection = trimmed;
            return false;
        }
        return currentSection === "[Removed Associations]"
            && trimmed.startsWith(`${key}=`)
            && getSchemeHandlerApplications(trimmed, key).includes(desktopFile);
    });
}

export function isDefaultSchemeHandler(content: string, protocol: string, desktopFile: string): boolean {
    const key = schemeHandlerKey(protocol);
    let currentSection = "";

    for (const line of content.split("\n")) {
        const trimmed = line.trim();
        if (isSectionHeader(trimmed)) {
            currentSection = trimmed;
            continue;
        }
        if (currentSection !== DEFAULT_APPLICATIONS_SECTION || !trimmed.startsWith(`${key}=`)) { continue; }
        return trimmed.slice(key.length + 1).split(";")[0]?.trim() === desktopFile;
    }

    return false;
}

export class DeepLinkService {
    // See docs : https://www.electronjs.org/docs/latest/tutorial/launch-app-from-url-in-another-app#main-process-mainjs

    private static instance: DeepLinkService;

    public static getInstance(): DeepLinkService {
        if (!DeepLinkService.instance) {
            DeepLinkService.instance = new DeepLinkService();
        }
        return DeepLinkService.instance;
    }

    private readonly listeners = new Map<string, Listerner[]>();

    private constructor() {}

    // On Linux (except Flatpak, which stays sandboxed and keeps the Electron behavior), Electron cannot
    // register protocol handlers because it passes the desktopName without the ".desktop" suffix to
    // xdg-settings, so the XDG mimeapps.list standard is used directly instead.
    private get useXdgProtocolRegistration(): boolean {
        return process.platform === "linux" && !IS_FLATPAK;
    }

    private readMimeAppsList(): string {
        const mimeAppsListPath = getMimeAppsListPath();
        return fs.existsSync(mimeAppsListPath) ? fs.readFileSync(mimeAppsListPath, "utf8") : "";
    }

    private writeMimeAppsList(content: string): void {
        const mimeAppsListPath = getMimeAppsListPath();
        fs.ensureDirSync(path.dirname(mimeAppsListPath));
        fs.writeFileSync(mimeAppsListPath, content);
    }

    private ensureLinuxDesktopEntry(): void {
        const applicationsDirectories = getApplicationsDirectories();
        if (applicationsDirectories.some(directory => fs.existsSync(path.join(directory, LINUX_DESKTOP_FILE_ID)))) {
            return;
        }

        const userApplicationsDirectory = applicationsDirectories[0];
        const desktopEntryPath = path.join(userApplicationsDirectory, LINUX_DESKTOP_FILE_ID);
        const executable = app.getPath("exe").replace(/[\\"$`]/g, String.raw`\$&`);
        const mimeTypes = LINUX_PROTOCOLS.map(protocol => schemeHandlerKey(protocol)).join(";");
        const desktopEntry = [
            "[Desktop Entry]",
            "Name=BSManager",
            `Exec="${executable}" %U`,
            "Terminal=false",
            "Type=Application",
            "StartupWMClass=bs-manager",
            `MimeType=${mimeTypes};`,
            "",
        ].join("\n");

        fs.ensureDirSync(userApplicationsDirectory);
        fs.writeFileSync(desktopEntryPath, desktopEntry);
    }

    private registerLinuxDeepLink(protocol: string): boolean {
        try {
            this.ensureLinuxDesktopEntry();
            const content = this.readMimeAppsList();
            const unmasked = updateSchemeHandlerAssociation(
                content,
                "[Removed Associations]",
                protocol,
                LINUX_DESKTOP_FILE_NAME,
                false,
            );
            this.writeMimeAppsList(setDefaultSchemeHandler(unmasked, protocol, LINUX_DESKTOP_FILE_NAME));
            return this.isLinuxDeepLinkRegistered(protocol);
        } catch (e) {
            log.error("Failed to register protocol handler", protocol, e);
            return false;
        }
    }

    private unRegisterLinuxDeepLink(protocol: string): boolean {
        try {
            const content = this.readMimeAppsList();
            const withoutDefault = removeDefaultSchemeHandler(content, protocol);
            const removed = updateSchemeHandlerAssociation(
                withoutDefault,
                "[Removed Associations]",
                protocol,
                LINUX_DESKTOP_FILE_NAME,
                true,
            );
            this.writeMimeAppsList(removed);
            return !this.isLinuxDeepLinkRegistered(protocol);
        } catch (e) {
            log.error("Failed to unregister protocol handler", protocol, e);
            return false;
        }
    }

    private isLinuxDeepLinkRegistered(protocol: string): boolean {
        try {
            if (!getApplicationsDirectories().some(directory => fs.existsSync(path.join(directory, LINUX_DESKTOP_FILE_ID)))) {
                return false;
            }
            const content = this.readMimeAppsList();
            return isDefaultSchemeHandler(content, protocol, LINUX_DESKTOP_FILE_NAME)
                && !isSchemeHandlerAssociationRemoved(content, protocol, LINUX_DESKTOP_FILE_NAME);
        } catch (e) {
            log.error("Failed to check protocol handler", protocol, e);
            return false;
        }
    }

    public registerDeepLink(protocol: string): boolean {
        if (this.useXdgProtocolRegistration) {
            return this.registerLinuxDeepLink(protocol);
        }

        if (process.defaultApp && process.argv.length >= 2) {
            return app.setAsDefaultProtocolClient(protocol, process.execPath, [path.resolve(process.argv[1])]);
        }

        return app.setAsDefaultProtocolClient(protocol);
    }

    public unRegisterDeepLink(protocol: string): boolean {
        if (this.useXdgProtocolRegistration) {
            return this.unRegisterLinuxDeepLink(protocol);
        }

        if (process.defaultApp && process.argv.length >= 2) {
            return app.removeAsDefaultProtocolClient(protocol, process.execPath, [path.resolve(process.argv[1])]);
        }

        return app.removeAsDefaultProtocolClient(protocol);
    }

    public isDeepLinkRegistered(protocol: string): boolean {
        if (this.useXdgProtocolRegistration) {
            return this.isLinuxDeepLinkRegistered(protocol);
        }

        if (process.defaultApp && process.argv.length >= 2) {
            return app.isDefaultProtocolClient(protocol, process.execPath, [path.resolve(process.argv[1])]);
        }

        return app.isDefaultProtocolClient(protocol);
    }

    public addLinkOpenedListener(protocol: string, fn: Listerner) {
        if (!this.listeners.has(protocol)) {
            this.listeners.set(protocol, [] as Listerner[]);
        }

        this.listeners.get(protocol).push(fn);
    }

    public removeLinkOpenedListener(protocol: string, fn: Listerner) {
        if (!this.listeners.get(protocol)?.length) {
            return;
        }

        const listeners = this.listeners.get(protocol);
        const fnIndex = listeners.findIndex(listener => listener === fn);

        if (fnIndex < 0) {
            return;
        }

        listeners.splice(fnIndex, 1);
    }

    public dispatchLinkOpened(link: string){

        log.info("DISPATCH", link);

        const url = new URL(link);

        const protocolListeners = this.listeners.get(url.protocol.replace(":", "")) ?? [];

        protocolListeners.forEach(listerner => {
            listerner(link);
        });
    }

    public isDeepLink(link: string): boolean {
        try {
            const url = new URL(link);
            const protocol = url.protocol.replace(":", "");
            return Array.from(this.listeners.keys()).some(key => key === protocol);
        } catch (e) {
            return false;
        }
    }
}

type Listerner = (link: string) => void;
