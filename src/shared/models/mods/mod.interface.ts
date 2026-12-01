// Any mods that are not supported in beatmods
export interface ExternalMod {
    name: string;
    files: string[];
}

// BBM Mods

export interface BbmFullMod {
    mod: BbmMod;
    version: BbmModVersion;
}

export interface BbmMod {
    id: number;
    name: string;
    summary: string;
    description: string;
    gameName: "BeatSaber";
    category: BbmCategories;
    authors: BbmUserAPIResponse[];
    status: BbmStatus;
    iconFileName: string;
    gitUrl: string;
    lastApprovedById: number;
    lastUpdatedById: number;
    createdAt: Date;
    updatedAt: Date;
}

export interface BbmModVersion {
    id: number;
    modId: number;
    author: BbmUserAPIResponse;
    modVersion: string;
    platform: BbmPlatform;
    zipHash: string;
    status: BbmStatus;
    dependencies: number[];
    contentHashes: BbmContentHash[];
    supportedGameVersions: BbmGameVersion[];
    downloadCount: number;
    lastApprovedById?: number;
    lastUpdatedById?: number;
    fileSize?: number;
    createdAt?: Date;
    updatedAt?: Date;
    /**
     * Set for plugins that are installed but not published on BeatMods.
     * They are discovered by parsing the BSIPA manifest embedded in the DLL,
     * and are listed (and uninstallable) as local mods in the UI.
     */
    isLocal?: boolean;
    /** Display name of a local plugin, taken from its BSIPA manifest. */
    localName?: string;
}

export interface BbmContentHash {
    path: string;
    hash: string;
}

export enum BbmStatus {
    Private = "private",
    Removed = "removed",
    Unverified = "unverified",
    Verified = "verified",
}

export enum BbmPlatform {
    SteamPC = `steampc`,
    OculusPC = `oculuspc`,
    UniversalPC = `universalpc`,
    UniversalQuest = `universalquest`,
}

export interface BbmGameVersion {
    readonly id: number;
    gameName: "BeatSaber";
    version: string; // semver
    defaultVersion: boolean;
}

export enum BbmCategories {
    Core = "core",
    Essential = "essential",
    Library = "library",
    Cosmetic = "cosmetic",
    PracticeTraining = "practice",
    Gameplay = "gameplay",
    StreamTools = "streamtools",
    UIEnhancements = "ui",
    Lighting = "lighting",
    TweaksTools = "tweaks",
    Multiplayer = "multiplayer",
    TextChanges = "text",
    Editor = "editor",
    Other = "other",
}

export interface BbmUserAPIResponse {
    id: number;
    username: string;
    githubId: string;
    sponsorUrl: string;
    displayName: string;
    bio: string;
    createdAt?: Date;
    updatedAt?: Date;
}

// https://raw.githubusercontent.com/bsmg/BSIPA-MetadataFileSchema/master/Schema.json
export interface ModMetadata {
    name: string;
    id: string | null;
    version: string;
    gameVersion: string;
    description: string;
    author: string;
    dependsOn?: Record<string, string>;
    conflictsWith?: Record<string, string>;
    loadAfter?: string[];
    loadBefore?: string[];
    feature?: Record<string, string>;
    icon?: string;
    files?: string[];
    links?: {
        "project-home"?: string;
        "project-source"?: string;
        donate?: string;
    };
    misc?: Record<string, string>;
}
