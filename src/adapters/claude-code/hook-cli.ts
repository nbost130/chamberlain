/**
 * `chamberlain hook`: Claude Code runs it on a hook event and it appends that event to the spool. `chamberlain hook install` prints the
 * `~/.claude/settings.json` block that runs it, and with `--write` merges it in.
 */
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

const defaults = (): HookDeps => ({
	state: STATE,
	settingsPath: tilde("~/.claude/settings.json"),
	command: selfArgv("hook"),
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

/** The shell line of the hook. A state directory that is not the default rides in it: a session's hooks do not get the daemon's environment. */
function hookCommand(d: HookDeps): string {
	const state = d.state === tilde("~/.local/state/chamberlain") ? "" : `CHAMBERLAIN_STATE=${quoted(d.state)} `;
	return `${state}${d.command.map(quoted).join(" ")}`;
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

export async function main(argv: string[] = process.argv.slice(2), d: HookDeps = defaults()): Promise<number> {
	if (!argv.length) return record(d);
	return argv[0] === "install" ? install(argv.slice(1), d) : usage();
}

if (import.meta.main) process.exit(await main());
