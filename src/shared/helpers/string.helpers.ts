const HashAlgorithmsLengths = {
    sha1: 40,
} as const;

export function findHashInString(str: string, algorithm: keyof typeof HashAlgorithmsLengths = 'sha1'): string | undefined {

    if(!str) { return undefined; }

    const hashLength = HashAlgorithmsLengths[algorithm];
    const regex = new RegExp(`[a-fA-F0-9]{${hashLength}}`, "g");
    const match = regex.exec(str);
    return match ? match[0] : undefined;
}

export function escapeRegExp(str: string): string {
    // Regex taken from lodash escapeRegExp function
    return str.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}

/**
 * Compare function for sort(): the order sort() uses without one (UTF-16 code units), which unlike
 * localeCompare doesn't depend on the locale, e.g. "Z" before "a".
 */
export function compareCodeUnits(a: string, b: string): number {
    if (a < b) { return -1; }
    return a > b ? 1 : 0;
}
