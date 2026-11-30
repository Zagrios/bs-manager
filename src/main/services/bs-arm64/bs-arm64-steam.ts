import { parse } from "@node-steam/vdf";
import path from "node:path";
import { HostFiles, localHostAccess } from "./host-access";

/**
 * What a native ARM64 launch reads from the Steam client's files: the reaper and Beat Saber's
 * Foveated Rendering switch. Port of bs-arm64's steam.py. files reads them where Steam runs (in the
 * Flatpak: on the host, as the sandbox doesn't see Steam's config/ and steamrtarm64/).
 */

/** Steam account id (userdata/<id>) = SteamID64 - this */
const STEAMID64_BASE = BigInt("76561197960265728");

type VdfNode = { [key: string]: VdfNode | string | number | boolean | null | undefined };

/**
 * Steam's process-tree helper. Steam starts every game as `reaper SteamLaunch AppId=<id> -- ...`;
 * from that it knows which app is running. Without it, Steam treats the game as a non-VR app:
 * the Frame's non-VR frame limiter applies and the desktop window shows in the VR overlay.
 */
export async function findSteamReaper(steamRoot: string, files: HostFiles = localHostAccess()): Promise<string | null> {
    for (const candidate of ["steamrtarm64/reaper", "ubuntu12_32/reaper"]) {
        const file = path.join(steamRoot, candidate);
        if (await files.isFile(file)) {
            return file;
        }
    }
    return null;
}

async function readVdf(file: string, files: HostFiles): Promise<VdfNode> {
    try {
        const text = await files.readText(file);
        return text === null ? {} : parse(text) as VdfNode;
    } catch {
        return {};
    }
}

/** Case-insensitive lookup: Steam isn't consistent about case. */
function vdfGet(node: unknown, key: string): unknown {
    if (!node || typeof node !== "object") { return undefined; }
    const record = node as VdfNode;
    if (key in record) { return record[key]; }
    const lower = key.toLowerCase();
    const found = Object.keys(record).find(k => k.toLowerCase() === lower);
    return found === undefined ? undefined : record[found];
}

function vdfPath(node: unknown, ...keys: string[]): unknown {
    return keys.reduce((current, key) => vdfGet(current, key), node);
}

function isNode(value: unknown): value is VdfNode {
    return !!value && typeof value === "object";
}

/** A flag such as MostRecent "1" (the VDF parser turns numeric strings into numbers) */
function isVdfOne(value: unknown): boolean {
    return value === 1 || value === "1";
}

/** Account id of the user logged in most recently, from config/loginusers.vdf. */
export async function mostRecentSteamUser(steamRoot: string, files: HostFiles = localHostAccess()): Promise<string | null> {
    const users = vdfPath(await readVdf(path.join(steamRoot, "config/loginusers.vdf"), files), "users");
    if (!isNode(users)) { return null; }
    const ids = Object.keys(users).filter(id => /^\d+$/.test(id) && isNode(users[id]));
    let best = ids.find(id => isVdfOne(vdfGet(users[id], "MostRecent"))) ?? null;
    if (!best) {
        const timestamp = (id: string) => Number(vdfGet(users[id], "Timestamp") ?? 0) || 0;
        for (const id of ids) {
            if (best === null || timestamp(id) > timestamp(best)) { best = id; }
        }
    }
    return best === null ? null : (BigInt(best) - STEAMID64_BASE).toString();
}

/**
 * The per-game "Foveated Rendering" switch (game properties → Performance), stored as
 * apps/<id>/FDMEnable in the most recent user's localconfig.vdf; absent when off.
 */
export async function steamFoveationEnabled(steamRoot: string, appId: string, files: HostFiles = localHostAccess()): Promise<boolean> {
    const user = await mostRecentSteamUser(steamRoot, files);
    if (user === null) { return false; }
    const config = await readVdf(path.join(steamRoot, "userdata", user, "config/localconfig.vdf"), files);
    const app = vdfPath(config, "UserLocalConfigStore", "Software", "Valve", "Steam", "apps", appId);
    return isNode(app) && isVdfOne(vdfGet(app, "FDMEnable"));
}
