/**
 * Failures of the native ARM64 runtime install or launch that the user can act on.
 * The code is for BSManager (which message to show), the message for logs and people.
 * The codes are bs-arm64's (its errors.py), so they mean the same as before the merge.
 */
export enum BsArm64ErrorCode {
    /** No Beat Saber_Data/globalgamemanagers */
    NOT_AN_INSTANCE = "NOT_AN_INSTANCE",
    /** Launch or uninstall on an instance without the runtime */
    NOT_INSTALLED = "NOT_INSTALLED",
    /** The game is built with another Unity version than the runtime */
    UNSUPPORTED_ENGINE = "UNSUPPORTED_ENGINE",
    PROTON_NOT_ARM64 = "PROTON_NOT_ARM64",
    /** Proton build not in runtime.json's protonVersions */
    PROTON_UNTESTED = "PROTON_UNTESTED",
    /** The prefix runtime was set up for another Proton build */
    PROTON_CHANGED = "PROTON_CHANGED",
    /** The runtime folder is incomplete, or its runtime.json is missing or unreadable */
    ARTIFACT_MISSING = "ARTIFACT_MISSING",
    /** Windows programs still running in the prefix */
    PREFIX_BUSY = "PREFIX_BUSY",
    /** Creating or setting up the prefix failed */
    PREFIX_FAILED = "PREFIX_FAILED",
    DOWNLOAD_FAILED = "DOWNLOAD_FAILED",
}

export class BsArm64Error extends Error {
    public constructor(public readonly code: BsArm64ErrorCode, message: string, options?: { cause?: unknown }) {
        super(message);
        this.name = "BsArm64Error";
        if (options?.cause !== undefined) {
            (this as { cause?: unknown }).cause = options.cause;
        }
    }
}
