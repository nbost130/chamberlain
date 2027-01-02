/**
 * The one command: `chamberlain <subcommand> [args]`. Each subcommand is a tool that also runs on its own from a checkout
 * (`bun src/ask.ts ...`); this dispatcher is what the standalone binary (scripts/build.ts) runs, and `bun src/cli.ts <subcommand>` works too.
 * The tools and the source file each one lives in are listed once, in COMMANDS (src/core/config/config.ts). A subcommand is loaded only when it
 * runs, so `--version` and `help` start without opening anything.
 *
 * The diagnostic commands (DEBUG_COMMANDS) are run as `chamberlain debug <name>`; `chamberlain <name>` still works for them, unlisted.
 */
import pkg from "../package.json" with { type: "json" };
import { adapterCommand } from "./adapters/index.ts";
import { COMMANDS, type CommandName, DEBUG_COMMANDS, isDebugCommand } from "./core/config/config.ts";

type Tool = { main: (argv: string[]) => unknown };

/** How each subcommand is loaded. Typed against COMMANDS, so a tool added there without a loader here does not compile. */
const LOAD: Record<CommandName, () => Promise<Tool>> = {
	daemon: () => import("./daemon.ts"),
	web: () => import("./web/server.ts"),
	ask: () => import("./ask.ts"),
	note: () => import("./note.ts"),
	decisions: () => import("./decisions.ts"),
	afk: () => import("./core/ops/afk.ts"),
	loops: () => import("./core/ops/loops-cli.ts"),
	reported: () => import("./core/ops/reported-cli.ts"),
	decided: () => import("./core/ops/decided.ts"),
	ruling: () => import("./core/ops/ruling.ts"),
	rulings: () => import("./core/ops/rulings-cli.ts"),
	butler: () => import("./core/ops/butler.ts"),
	migrate: () => import("./core/config/migrate.ts"),
	config: () => import("./core/config/config-cmd.ts"),
	models: () => import("./models.ts"),
	brief: () => import("./brief.ts"),
	wakes: () => import("./wakes.ts"),
	triage: () => import("./triage.ts"),
	"steward-health": () => import("./steward-health.ts"),
	overhead: () => import("./overhead.ts"),
	distill: () => import("./distill.ts"),
	"desk-allowlist": () => import("./desk-allowlist.ts"),
	peek: () => adapterCommand("peek"),
	t3x: () => adapterCommand("t3x"),
	tokens: () => import("./tokens.ts"),
	compat: () => adapterCommand("compat"),
	"queue-waits": () => adapterCommand("queue-waits"),
	"switch-steward": () => adapterCommand("switch-steward"),
	steward: () => adapterCommand("steward"),
	"synthetic-wake": () => adapterCommand("synthetic-wake"),
	hook: () => adapterCommand("hook"),
	"prepare-pr": () => import("./prepare-pr.ts"),
	// An optional module, reached through the registry, which names it and no other file does (src/architecture.test.ts).
	mail: async () => {
		const { moduleMain } = await import("./modules/index.ts");
		return { main: (argv) => moduleMain("mail", argv) };
	},
};

/** One line for each subcommand, as `chamberlain help` lists them. */
const ABOUT: Record<CommandName, string> = {
	daemon: "run the daemon: watch agent sessions and wake the Steward",
	web: "serve the decision-queue page (--test: fixture data, loopback only); web link: print its links with the key; web rotate-token: new key, old links stop",
	ask: "put one question on the decision queue ('<json>' or - for stdin)",
	note: "a thread's report to the Steward, held for its next idle moment: --from <title> [--thread <id>] [--server <name>] '<text>' (or - for stdin)",
	decisions: "decisions repost: post the pinned Decisions view again in its thread (the view key only; no question)",
	models:
		"models import | selection <role> | confirm | release | reservations [release <request-id>] | status | doctor | catalog <server>: model selection, readiness and catalog",
	afk: "away mode and the held ledger: enter|status|hold|held|note|close|close-card|close-question|brief|exit",
	loops:
		"Steward open-loops ledger: list [--json]|set <key> <summary> [--rounds <n>] [--owner <who>]|close <key> [how]|cutover",
	reported:
		"cross-tick already-reported ledger: check|record|ack|list (--source <src> --policy escalating|on-change|daily|once --mode shadow|live)",
	decided: "log a self-answer, or list the last ones",
	ruling: "propose a ruling, record one stated in chat, reword a proposal, change its scope, or list them",
	rulings:
		'rulings --for <owner/name|everywhere> --render|--json: the rulings a builder brief carries; rulings heard "<words>": relayed words for the auto-offer',
	butler: "start, stop or list butler threads",
	migrate: "check every config and state file, and upgrade the old ones",
	config:
		"config migrate|revert [--dry-run]: move the old files into config.json and secrets/, or back; config show; config get <key>",
	brief: "print the Steward's hand-off (steward) or the Alert Desk's prompt (desk)",
	wakes: "wakes that stopped sending: list|retry|cancel",
	triage: "critical alert tasks: ack|resolve|status <ao_ref> | list [--all]",
	"steward-health": "print the Steward's health; steward-health tokens: its token usage per wake (needs stewardTokens)",
	overhead:
		"the Steward's overhead per merged PR, its no-op wake rate and spend share; overhead close <id> ends an investigation; --json",
	distill: "queue escalations and corrections per merged PR, with weekly history; --days N; --json",
	"desk-allowlist": "the Alert Desk's command allowlist: hook|check '<command>'",
	peek: "the end of a thread in plain lines",
	t3x: "act on a T3 thread by hand: threads|read|respond|send",
	tokens: "renew [server]: replace a T3 read token",
	compat: "print what a T3 server reports and whether it is in the tested range",
	"queue-waits": "how long wakes waited, from the database and T3's state",
	"switch-steward": "alias: prepare a Steward switch (requires --live)",
	steward: "steward prepare|switch|status|expire: generation switch protocol",
	"synthetic-wake": "queue one test wake for the Steward",
	hook: "Claude Code: record a hook event from stdin; hook install [--write] prints or merges the settings.json lines",
	"prepare-pr": "poll no-mistakes prepare-pr runs: status|link|clear|links (daemon uses sweep.preparePr)",
	mail: "optional email triage (off unless config.json has a mail section): status",
};

export const VERSION: string = pkg.version;

const line = (c: CommandName) => `  ${c.padEnd(15)}${ABOUT[c]}`;

export const usage = (): string =>
	[
		`chamberlain ${VERSION}: watches your coding-agent threads and wakes the Steward only when something needs it.`,
		"",
		"usage: chamberlain <command> [args]    chamberlain --version",
		"",
		...(Object.keys(COMMANDS) as CommandName[]).filter((c) => !isDebugCommand(c)).map(line),
		`  ${"debug".padEnd(15)}diagnostic commands: chamberlain debug help`,
	].join("\n");

/** What `chamberlain debug help` prints. */
export const debugUsage = (): string =>
	["usage: chamberlain debug <command> [args]", "", ...DEBUG_COMMANDS.map(line)].join("\n");

/** `debug <sub> ...` is the command `sub`; the help forms and an unknown `sub` are answered here, with the exit code to use. */
function routeDebug(rest: string[]): { cmd: string; rest: string[] } | number {
	const [sub, ...more] = rest;
	if (sub === undefined || sub === "help" || sub === "--help" || sub === "-h") {
		console.log(debugUsage());
		return sub === undefined ? 2 : 0;
	}
	if (!isDebugCommand(sub)) {
		console.error(`chamberlain: unknown debug command "${sub}"\n\n${debugUsage()}`);
		return 2;
	}
	return { cmd: sub, rest: more };
}

/** Loads one command and runs it. A failing tool prints one line and gives exit 1; the two that stay up keep their stack trace. */
async function runCommand(cmd: CommandName, rest: string[]): Promise<number> {
	try {
		const code = await (await LOAD[cmd]()).main(rest);
		if (typeof code === "number") return code;
	} catch (e) {
		// The tools that run as scripts print an error as one line and exit 1; the two that stay up keep Bun's stack trace for the crash report.
		if (cmd === "daemon" || cmd === "web") throw e;
		console.error(String(e instanceof Error ? e.message : e));
		return 1;
	}
	return 0;
}

/** Runs `chamberlain <argv>`; returns the process exit code to use when the tool does not set one itself. */
export async function run(argv: string[]): Promise<number> {
	let [cmd, ...rest] = argv;
	if (cmd === "debug") {
		const routed = routeDebug(rest);
		if (typeof routed === "number") return routed;
		({ cmd, rest } = routed);
	}
	if (cmd === "--version" || cmd === "-v" || cmd === "version") {
		console.log(VERSION);
		return 0;
	}
	if (cmd === undefined || cmd === "help" || cmd === "--help" || cmd === "-h") {
		console.log(usage());
		return cmd === undefined ? 2 : 0;
	}
	if (!Object.hasOwn(LOAD, cmd)) {
		console.error(`chamberlain: unknown command "${cmd}"\n\n${usage()}`);
		return 2;
	}
	return runCommand(cmd as CommandName, rest);
}

if (import.meta.main) {
	// Read the exit code AFTER the tool ran: `process.exitCode ||= await run(...)` reads it first, and then overwrites what the tool set (exit 1 from `config get`, `config migrate`) with run's 0.
	const code = await run(process.argv.slice(2));
	process.exitCode ||= code;
}
