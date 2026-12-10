import { compareCodeUnits } from "shared/helpers/string.helpers";

/**
 * Make Unity's UWP ARM64 UnityOpenXR.dll loadable in a desktop (Wine) process.
 * Port of bs-arm64's openxr_patch.py.
 *
 * Unity ships UnityOpenXR.dll for ARM64 only as a UWP (Windows Store app) build. It's the same code
 * as a desktop build, but it imports three things a desktop process doesn't have:
 *
 * - MSVCP140_APP.dll, VCRUNTIME140_APP.dll: the Store versions of the C++ runtime. The desktop
 *   msvcp140.dll / vcruntime140.dll have the same functions.
 * - LoadPackagedLibrary: loads a DLL from the app's package. Wine only has a stub (there is no
 *   package). LoadLibraryW does the same for us; its signature lacks the second, "reserved" argument,
 *   which is harmless on ARM64 (arguments are passed in registers, the extra one is ignored).
 *
 * How a DLL names its imports (PE format, "import directory"):
 *
 *   import directory: one 20-byte descriptor per imported DLL, ending with an all-zero one
 *     descriptor: OriginalFirstThunk | TimeDateStamp | ForwarderChain | Name | FirstThunk
 *       Name -> "MSVCP140_APP.dll\0"                           (the DLL to load)
 *       OriginalFirstThunk -> list of 8-byte entries, ending with 0, one per imported function
 *         entry -> hint/name: 2-byte hint, then "FunctionName\0"
 *                (if the top bit is set, the entry is an ordinal number instead; we skip those)
 *
 * All of these are RVAs (addresses once loaded), which offset() turns into file positions.
 *
 * The patch only overwrites strings in place, with a shorter or equally long name padded with NUL
 * bytes, so nothing in the file moves:
 *   "MSVCP140_APP.dll"     -> "msvcp140.dll"
 *   "VCRUNTIME140_APP.dll" -> "vcruntime140.dll"
 *   the DLL that provides LoadPackagedLibrary (an api-ms-win-... set) -> "kernel32.dll",
 *   and its function name "LoadPackagedLibrary" -> "LoadLibraryW"
 */

const IMAGE_FILE_MACHINE_ARM64 = 0xaa64;
/** Index of the import table in the optional header's data directories */
const IMPORT_DIRECTORY = 1;
/** Import by number, not by name */
const ORDINAL_FLAG64 = BigInt(1) << BigInt(63);

type Section = { va: number; size: number; raw: number };
type ImportedDll = { nameRva: number; name: string; funcs: { hintRva: number; name: string }[] };

/** Just enough of a PE32+ (64-bit) image to walk its imports. Out-of-range reads throw Node's ERR_OUT_OF_RANGE. */
class PeImage {
    public readonly machine: number;
    private readonly importRva: number;
    private readonly sections: Section[] = [];

    public constructor(private readonly data: Buffer) {
        // The DOS header at 0x3C points at the "PE\0\0" signature; the COFF header follows it.
        const pe = data.readUInt32LE(0x3c);
        if (data.toString("latin1", pe, pe + 4) !== "PE\0\0") { throw new Error("not a PE file"); }
        this.machine = data.readUInt16LE(pe + 4);
        const nsections = data.readUInt16LE(pe + 6);
        const optSize = data.readUInt16LE(pe + 20);
        const opt = pe + 24; // optional header
        if (data.readUInt16LE(opt) !== 0x20b) { throw new Error("not a PE32+ image"); }
        // The data directories start 112 bytes into a PE32+ optional header, 8 bytes (RVA, size) each.
        this.importRva = data.readUInt32LE(opt + 112 + IMPORT_DIRECTORY * 8);
        // Section table, right after the optional header: where each section's bytes are in the file
        for (let i = 0; i < nsections; i++) {
            const s = opt + optSize + i * 40;
            const vsize = data.readUInt32LE(s + 8);
            const va = data.readUInt32LE(s + 12);
            const rawSize = data.readUInt32LE(s + 16);
            const raw = data.readUInt32LE(s + 20);
            this.sections.push({ va, size: Math.max(vsize, rawSize), raw });
        }
    }

    /** File position of an RVA: find the section that contains it. */
    public offset(rva: number): number {
        const section = this.sections.find(({ va, size }) => va <= rva && rva < va + size);
        if (!section) { throw new Error(`RVA 0x${rva.toString(16)} outside all sections`); }
        return rva - section.va + section.raw;
    }

    /** The NUL-terminated string at an RVA. */
    public cstr(rva: number): string {
        const off = this.offset(rva);
        const end = this.data.indexOf(0, off);
        if (end < 0) { throw new Error(`unterminated string at RVA 0x${rva.toString(16)}`); }
        return this.data.toString("latin1", off, end);
    }

    /** Every imported DLL with its by-name imports. */
    public imports(): ImportedDll[] {
        const dlls: ImportedDll[] = [];
        let off = this.offset(this.importRva);
        for (;;) {
            const originalFirstThunk = this.data.readUInt32LE(off);
            const nameRva = this.data.readUInt32LE(off + 12);
            const firstThunk = this.data.readUInt32LE(off + 16);
            if (!nameRva) { return dlls; } // the all-zero descriptor ends the list
            let thunk = this.offset(originalFirstThunk || firstThunk);
            const funcs: ImportedDll["funcs"] = [];
            for (;;) {
                const entry = this.data.readBigUInt64LE(thunk);
                if (!entry) { break; }
                if (!(entry & ORDINAL_FLAG64)) {
                    const hintRva = Number(entry & BigInt(0xffffffff));
                    if (BigInt(hintRva) !== entry) { throw new Error("import entry out of range"); }
                    funcs.push({ hintRva, name: this.cstr(hintRva + 2) }); // skip the 2-byte hint
                }
                thunk += 8;
            }
            dlls.push({ nameRva, name: this.cstr(nameRva), funcs });
            off += 20;
        }
    }
}

const DLL_RENAMES: Record<string, string> = {
    "MSVCP140_APP.dll": "msvcp140.dll",
    "VCRUNTIME140_APP.dll": "vcruntime140.dll",
};
const EXPECTED_PATCHES = ["LoadPackagedLibrary", "MSVCP140_APP.dll", "VCRUNTIME140_APP.dll"];

/** The image and its imports; a file shorter than its headers say is "not a valid PE file". */
function readImports(data: Buffer): { pe: PeImage; imports: ImportedDll[] } {
    try {
        const pe = new PeImage(data);
        return { pe, imports: pe.imports() };
    } catch (error) {
        // Buffer reads past the end throw ERR_OUT_OF_RANGE / ERR_BUFFER_OUT_OF_BOUNDS
        if ((error as NodeJS.ErrnoException).code?.startsWith?.("ERR_")) {
            throw new Error(`not a valid PE file: ${(error as Error).message}`);
        }
        throw error;
    }
}

/**
 * Rewrites the UWP imports in data, in place. Returns what it patched: the renamed DLLs and
 * "LoadPackagedLibrary".
 */
function patchImports(data: Buffer, pe: PeImage, imports: ImportedDll[]): Set<string> {
    /** Replace the string old at rva with new, padded with NUL bytes to the same length. */
    const overwrite = (rva: number, oldName: string, newName: string) => {
        const off = pe.offset(rva);
        if (data.toString("latin1", off, off + oldName.length) !== oldName || newName.length > oldName.length) {
            throw new Error(`cannot replace ${JSON.stringify(oldName)}`);
        }
        data.fill(0, off, off + oldName.length);
        data.write(newName, off, "latin1");
    };

    const patched = new Set<string>();
    for (const { nameRva, name, funcs } of imports) {
        if (name in DLL_RENAMES) {
            overwrite(nameRva, name, DLL_RENAMES[name]);
            patched.add(name);
        }
        for (const func of funcs) {
            if (func.name === "LoadPackagedLibrary") {
                // We point the whole descriptor at kernel32.dll, so it must import nothing else
                // (another function of that api-ms-win DLL might not be in kernel32).
                if (funcs.length !== 1) {
                    throw new Error("LoadPackagedLibrary shares its import descriptor; cannot redirect the DLL");
                }
                overwrite(nameRva, name, "kernel32.dll");
                overwrite(func.hintRva + 2, "LoadPackagedLibrary", "LoadLibraryW");
                patched.add("LoadPackagedLibrary");
            }
        }
    }
    return patched;
}

/**
 * The patched DLL. Throws if the import layout isn't the one we know, rather than returning a DLL
 * that would fail at load time.
 */
export function patchUnityOpenXr(dll: Buffer): Buffer {
    const data = Buffer.from(dll);
    const { pe, imports } = readImports(data);
    if (pe.machine !== IMAGE_FILE_MACHINE_ARM64) {
        throw new Error(`expected an ARM64 image, got machine 0x${pe.machine.toString(16)}`);
    }
    // In code unit order, like EXPECTED_PATCHES
    const done = [...patchImports(data, pe, imports)].sort(compareCodeUnits);
    if (done.join("\n") !== EXPECTED_PATCHES.join("\n")) {
        throw new Error(`unexpected import layout; patched only ${JSON.stringify(done)}`);
    }
    return data;
}
