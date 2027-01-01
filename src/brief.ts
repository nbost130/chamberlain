/**
 * Prints the Steward's hand-off: `bun src/brief.ts steward [--thread <threadId>] [--predecessor <threadId>] [--mode test|live]`. The text is built by
 * src/core/steward/brief.ts; the sentences about the backend come from the adapter that serves the Steward's own server, and the operator's
 * brief fragments (`<config>/brief.d/*.md`) are appended last.
 *
 * `bun src/brief.ts start` prints the first message of a new Steward thread (docs/steward-start.md) with the commands of the running build, and
 * `bun src/brief.ts wake-prompt` the prompt of its wake task (docs/steward-wake-prompt.md), so a binary install needs no checkout for either.
 *
 * `bun src/brief.ts desk` prints the Alert Desk's standing prompt (docs/alert-desk-prompt.md, or `alert-desk-prompt.md` in the config
 * directory when there is one), filled in from the config: `principalName`, the Steward's own server in servers.json, the command that
 * runs the desk allowlist hook, the ask command the desk allowlist accepts (`deskAskCommand`: DESK_ASK_PATH, else this build's own), and
 * the morning sources in alert-desk.json (src/core/desk/alert-desk.ts `renderDeskPrompt`).
 */
import { existsSync, readFileSync } from "node:fs";
import { adapterEntry, adapterNameFor, loadServers } from "./adapters/index.ts";
import { CONF, principal, REPO, selfCommand } from "./core/config/config.ts";
import { thread } from "./core/config/layout.ts";
import { startup } from "./core/config/migrate.ts";
import { homeServer, type ServerEntry } from "./core/config/servers.ts";
import { deskAskCommand, readOperator, renderDeskPrompt } from "./core/desk/alert-desk-prompt.ts";
import { readAfk } from "./core/ops/afk-held.ts";
import { loadOperatingRules } from "./core/ops/rules.ts";
import { rulingsBriefText } from "./core/ops/rulings-read.ts";
import { loadBriefFragments, stewardBrief } from "./core/steward/brief.ts";
import { defaultStore } from "./core/store/default-store.ts";
import { DESK_PROMPT_FILE, WAKE_PROMPT_FILE } from "./embedded.ts";

const text = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");

/** The first message of a new Steward thread, as the home server's adapter words it. */
function printStart(argv: string[]) {
	const name = adapterNameFor(CONF);
	const start = adapterEntry(name).start;
	if (!start) {
		console.error(`${selfCommand("brief")} start: the ${name} adapter has no first message for a Steward`);
		process.exit(1);
	}
	const modeIdx = argv.indexOf("--mode");
	console.log(start({ conf: CONF, mode: modeIdx >= 0 && argv[modeIdx + 1] === "test" ? "test" : "live" }));
}

function printDesk(home: ServerEntry) {
	const notes = adapterEntry(home.adapter).deskPrompt;
	if (!notes) {
		console.error(`${selfCommand("brief")} desk: the ${home.adapter} adapter has no Alert Desk`);
		process.exit(1);
	}
	const own = `${CONF}/alert-desk-prompt.md`;
	const template = existsSync(own) ? text(own) : text(DESK_PROMPT_FILE);
	const operator = readOperator(CONF, (m) => console.error(m));
	console.log(
		renderDeskPrompt(template, {
			principalName: principal(),
			serverName: home.name,
			allowlistHook: `${selfCommand("desk-allowlist")} hook`,
			askCommand: deskAskCommand(),
			morning: operator.morning,
			shapes: operator.shapes,
			gatherer: operator.gatherer,
			notes,
		}),
	);
}

export function main(argv: string[] = process.argv.slice(2)) {
	const sub = selfCommand("brief");
	if (!["steward", "desk", "start", "wake-prompt"].includes(argv[0] ?? "")) {
		console.error(
			`usage: ${sub} steward [--thread <threadId>] [--predecessor <threadId>] [--mode test|live] | ${sub} desk | ${sub} start | ${sub} wake-prompt`,
		);
		process.exit(2);
	}
	// The two that need no database: the first message of a new Steward thread, and the prompt of its wake task.
	if (argv[0] === "start") return printStart(argv);
	if (argv[0] === "wake-prompt") {
		process.stdout.write(text(WAKE_PROMPT_FILE));
		return;
	}
	startup();
	const store = defaultStore();
	const flag = (n: string) => {
		const i = argv.indexOf(n);
		return i >= 0 ? argv[i + 1] : undefined;
	};
	const servers = loadServers(CONF);
	const home = homeServer(servers);
	if (argv[0] === "desk") return printDesk(home);
	console.log(
		stewardBrief({
			mode: flag("--mode") === "live" ? "live" : "test",
			repo: REPO,
			rights: text(`${CONF}/decision-rights.md`),
			rulings: rulingsBriefText(store),
			operatingRules: loadOperatingRules(CONF),
			afk: readAfk(store),
			environments: servers,
			predecessor: flag("--predecessor"),
			notes: adapterEntry(home.adapter).brief?.({
				repo: REPO,
				stewardThread: flag("--thread") ?? store.steward.current()?.thread ?? thread(CONF, "steward"),
			}),
			fragments: loadBriefFragments(CONF),
		}),
	);
}

if (import.meta.main) main();
