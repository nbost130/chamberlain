/**
 * `chamberlain hook`: Claude Code runs it on a hook event and it appends that event to the spool. `chamberlain hook install` prints the
 * `~/.claude/settings.json` block that runs it, and with `--write` merges it in.
 */
import { realpathSync } from "node:fs";
import { STATE, selfArgv, selfCommand, tilde } from "../../core/config/config.ts";
import { installHooks, settingsBlock } from "./hook-install.ts";
import { appendHook, hookRecord } from "./hooks.ts";

export type HookDeps = {
	state: string;
	settingsPath: string;
	/** The program and arguments a hook runs. */
	command: readonly string[];
	stdin(): Promise<string>;
	now(): number;
};

export const hookDefaults = (): HookDeps => ({
	state: STATE,
	settingsPath: tilde("~/.claude/settings.json"),
	// Read only by `install`: a hook event must not depend on what is on PATH.
	get command() {
		return stableCommand(selfArgv("hook"), Bun.which("chamberlain"));
	},
	stdin: () => Bun.stdin.text(),
	now: Date.now,
});

/** One hook event. Always exit 0 and print nothing on stdout: Claude Code reads both, and a hook of ours must never hold up a session. */
async function record(d: HookDeps): Promise<number> {
	try {
		const event = hookRecord(await d.stdin(), d.now());
		if (event) appendHook(d.state, event);
	} catch (e) {
		console.error(`chamberlain hook: ${e instanceof Error ? e.message : String(e)}`);
	}
	return 0;
}

const quoted = (word: string): string => (/^[\w./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

/**
 * The shell line of the hook. Claude Code runs a hook in the session's directory, and Bun (compiled or not) reads `bunfig.toml`, its
 * `preload` included, and `.env` from where it starts: in a cloned repository that would run the repository's code. So the line leaves for
 * `/` first. A state directory that is not the default rides in it: a session's hooks do not get the daemon's environment.
 */
function hookCommand(d: HookDeps): string {
	const state = d.state === tilde("~/.local/state/chamberlain") ? "" : `CHAMBERLAIN_STATE=${quoted(d.state)} `;
	return `cd / && ${state}${d.command.map(quoted).join(" ")}`;
}

/** The `chamberlain` on PATH when it is this binary: a package manager's link outlives an upgrade, the versioned path under it does not. */
export function stableCommand(
	argv: readonly string[],
	onPath: string | null,
	resolve: (path: string) => string = realpathSync,
): string[] {
	const [program = "", ...rest] = argv;
	// A link that cannot be followed (broken, or replaced mid-upgrade) compares as written.
	const real = (path: string): string => {
		try {
			return resolve(path);
		} catch {
			return path;
		}
	};
	return onPath && real(onPath) === real(program) ? [onPath, ...rest] : [...argv];
}

function install(argv: string[], d: HookDeps): number {
	const write = argv.length === 1 && argv[0] === "--write";
	if (argv.length && !write) return usage();
	const command = hookCommand(d);
	if (!write) {
		console.log(JSON.stringify(settingsBlock(command), null, 2));
		console.error(
			`\nNothing was changed. Merge this into ${d.settingsPath}, or run: ${selfCommand("hook")} install --write`,
		);
		return 0;
	}
	const done = installHooks(d.settingsPath, command, d.now());
	console.log(
		done.changed
			? `hooks written to ${d.settingsPath}${done.backup ? ` (the file before: ${done.backup})` : ""}`
			: `hooks already in ${d.settingsPath}; nothing changed`,
	);
	return 0;
}

function usage(): number {
	console.error(
		`usage: ${selfCommand("hook")} [install [--write]]   (with no argument: reads one hook event on stdin)`,
	);
	return 2;
}

export async function main(argv: string[] = process.argv.slice(2), d: HookDeps = hookDefaults()): Promise<number> {
	if (!argv.length) return record(d);
	return argv[0] === "install" ? install(argv.slice(1), d) : usage();
}

if (import.meta.main) process.exit(await main());
