import { ChildProcess, spawn } from "node:child_process";
import log from "electron-log";
import { BsArm64Error, BsArm64ErrorCode } from "./bs-arm64-error";
import { HostAccess, programName } from "./host-access";
import { CommandRunner, ProtonCommand } from "./proton-build";

const HOST_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** Time a timed-out program gets to exit after SIGTERM before it is killed */
const KILL_GRACE_MS = 5000;

export function isFlatpak(env: NodeJS.ProcessEnv = process.env): boolean {
    return env.container === "flatpak";
}

/**
 * Stops a timed-out child: SIGTERM first, because flatpak-spawn passes it on to the program on the
 * host, while SIGKILL would only end flatpak-spawn and leave the program running there.
 */
function stop(child: ChildProcess): void {
    child.kill("SIGTERM");
    setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); }
    }, KILL_GRACE_MS).unref();
}

/**
 * The CommandRunner BSManager uses: spawns the program directly (no shell), with its output
 * discarded and a time limit, so a hanging wine ends in an error message instead of a stuck
 * install. In the Flatpak, the program runs on the host (flatpak-spawn --host), like BSManager's
 * other Proton commands, with the command's variables passed through --env.
 */
export function spawnCommandRunner(options: { flatpak?: boolean } = {}): CommandRunner {
    const flatpak = options.flatpak ?? isFlatpak();
    return (command: ProtonCommand) => new Promise<boolean>(resolve => {
        const env = { ...command.env };
        if (command.pathPrepend) {
            // The sandbox's PATH means nothing on the host
            env.PATH = `${command.pathPrepend}:${flatpak ? HOST_PATH : process.env.PATH ?? HOST_PATH}`;
        }
        const [file, args] = flatpak
            ? ["flatpak-spawn", ["--host", ...Object.entries(env).map(([key, value]) => `--env=${key}=${value}`), command.file, ...command.args]]
            : [command.file, command.args];
        log.info("bs-arm64: running", file, args.join(" "));
        let settled = false;
        const done = (ok: boolean) => {
            if (settled) { return; }
            settled = true;
            clearTimeout(timer);
            resolve(ok);
        };
        const child = spawn(file, args, { env: { ...process.env, ...env }, stdio: "ignore" });
        const timer = setTimeout(() => {
            log.warn("bs-arm64: timed out", command.file, command.args.join(" "));
            stop(child);
            done(false);
        }, command.timeoutMs);
        child.on("error", error => {
            log.warn("bs-arm64: could not run", command.file, error);
            done(false);
        });
        child.on("exit", code => done(code === 0));
    });
}

type HostResult = { code: number | null; stdout: string };

/** Runs a program on the Flatpak's host and collects its output. Rejects if it can't be started or times out. */
function runOnHost(args: string[], timeoutMs = 30_000): Promise<HostResult> {
    return new Promise((resolve, reject) => {
        const child = spawn("flatpak-spawn", ["--host", ...args], { stdio: ["ignore", "pipe", "ignore"] });
        const chunks: Buffer[] = [];
        const timer = setTimeout(() => {
            stop(child);
            reject(new Error(`timed out: ${args.join(" ")}`));
        }, timeoutMs);
        child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
        child.on("error", error => {
            clearTimeout(timer);
            reject(error);
        });
        child.on("close", code => {
            clearTimeout(timer);
            resolve({ code, stdout: Buffer.concat(chunks).toString("utf8") });
        });
    });
}

/**
 * Lists the host's processes in the prefix given as $1, as "<pid>\t<argv0>" lines: what
 * runningPrefixPrograms reads from /proc, done by bash on the host. Only the user's own processes
 * (the others' environ isn't readable anyway); tr and grep -F are in every distribution.
 */
export const HOST_PREFIX_PROGRAMS_SCRIPT = `
for dir in /proc/[0-9]*; do
    [ -O "$dir" ] || continue
    if tr '\\0' '\\n' 2>/dev/null < "$dir/environ" | grep -qxF -e "WINEPREFIX=$1" -e "WINEPREFIX=$1/"; then
        name=$(tr '\\0' '\\n' 2>/dev/null < "$dir/cmdline" | head -n 1)
        printf '%s\\t%s\\n' "\${dir#/proc/}" "$name"
    fi
done
exit 0
`;

/** "<pid>\t<argv0>" lines -> PID -> program name */
export function parseHostPrefixPrograms(output: string): Map<number, string> {
    const programs = new Map<number, string>();
    for (const line of output.split("\n")) {
        const match = /^(\d+)\t(.*)$/.exec(line);
        if (match) { programs.set(Number.parseInt(match[1], 10), programName(match[2])); }
    }
    return programs;
}

/**
 * The Flatpak's host, reached through flatpak-spawn --host (BSManager's Flatpak may talk to
 * org.freedesktop.Flatpak for its Proton commands already). Paths are the same on both sides for
 * the folders the sandbox has access to.
 */
export function flatpakHostAccess(run: (args: string[]) => Promise<HostResult> = runOnHost): HostAccess {
    return {
        isFile: file => run(["test", "-f", file]).then(result => result.code === 0, () => false),
        readText: file => run(["cat", "--", file]).then(result => (result.code === 0 ? result.stdout : null), (): null => null),
        prefixPrograms: async pfx => {
            const result = await run(["bash", "-c", HOST_PREFIX_PROGRAMS_SCRIPT, "bash", pfx]).catch((error: Error): HostResult => {
                log.warn("bs-arm64: could not list the host's processes", error);
                return { code: null, stdout: "" };
            });
            if (result.code !== 0) {
                // Unknown is not idle: installing could replace files a running game has open
                throw new BsArm64Error(BsArm64ErrorCode.PREFIX_FAILED, `could not check for programs running in ${pfx} on the host`);
            }
            return parseHostPrefixPrograms(result.stdout);
        },
    };
}

/** The HostAccess BSManager passes to the native ARM64 runtime: the host in the Flatpak, else undefined (this machine). */
export function bsArm64HostAccess(flatpak = isFlatpak()): HostAccess | undefined {
    return flatpak ? flatpakHostAccess() : undefined;
}
