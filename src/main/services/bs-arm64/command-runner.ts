import { spawn } from "node:child_process";
import log from "electron-log";
import { CommandRunner, ProtonCommand } from "./proton-build";

const HOST_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/**
 * The CommandRunner BSManager uses: spawns the program directly (no shell), with its output
 * discarded and a time limit, so a hanging wine ends in an error message instead of a stuck
 * install. In the Flatpak, the program runs on the host (flatpak-spawn --host), like BSManager's
 * other Proton commands, with the command's variables passed through --env.
 */
export function spawnCommandRunner(options: { flatpak?: boolean } = {}): CommandRunner {
    const flatpak = options.flatpak ?? process.env.container === "flatpak";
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
            child.kill("SIGKILL");
            done(false);
        }, command.timeoutMs);
        child.on("error", error => {
            log.warn("bs-arm64: could not run", command.file, error);
            done(false);
        });
        child.on("exit", code => done(code === 0));
    });
}
