/**
 * `chamberlain rulings`: the rulings a builder's brief carries, read from the one rulings table (nothing is copied into another file), and
 * the door for the principal's words the Steward relays from chat to the ruling auto-offer.
 *
 *   chamberlain rulings --for <owner/name|everywhere> --render   the cite lines for a builder or butler on that repository (or on none):
 *                                                               every `everywhere` ruling in force, and for a repository the ones scoped to it.
 *                                                               A `steward` ruling never leaves the Steward.
 *   chamberlain rulings --for <owner/name|everywhere> --json     the same rulings as JSON
 *   chamberlain rulings heard "<their exact words>" [--item Q-..] [--repo owner/name] [--thread <title>] [--server <name>] [--thread-id <id>]
 *                                                               words the principal said in chat, for the auto-offer (rulings.autoOffer). Off,
 *                                                               it keeps nothing and says so. It never saves a ruling: at most a question is filed.
 */
import { CONF } from "../config/config.ts";
import { cfg } from "../config/layout.ts";
import { startup } from "../config/migrate.ts";
import { parseRulingsConfig } from "../config/rulings-config.ts";
import { defaultStore } from "../store/default-store.ts";
import { type Heard, hearWords } from "./ruling-offer.ts";
import { readRulings } from "./rulings.ts";
import { renderFor, rulingsFor } from "./rulings-read.ts";
import { parseScope, parseTarget } from "./rulings-scope.ts";

const USAGE =
	'usage: rulings --for <owner/name|everywhere> (--render|--json) | rulings heard "<their exact words>" [--item Q-..] [--repo owner/name] [--thread <title>] [--server <name>] [--thread-id <id>]';

/** Pure: the `--for` call, checked. Throws on a missing target, an unknown flag, or neither output. */
export function parseForArgs(argv: string[]): { target: string; as: "render" | "json" } {
	let target: string | undefined;
	let as: "render" | "json" | undefined;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--for") target = parseTarget(argv[++i]);
		else if (a === "--render" || a === "--json") as = a === "--render" ? "render" : "json";
		else throw Error(`unknown argument ${a}`);
	}
	if (!target) throw Error("--for needs a repository (owner/name) or everywhere");
	if (!as) throw Error("say --render or --json");
	return { target, as };
}

const HEARD_FLAGS: Record<string, keyof Heard> = {
	"--item": "item",
	"--repo": "repo",
	"--thread": "thread",
	"--server": "server",
	"--thread-id": "threadId",
};

/** Pure: an owner/name repository, checked. */
function repoOf(v: string): string {
	const s = parseScope(v);
	if (!s.startsWith("repo:")) throw Error(`--repo takes owner/name, got "${v}"`);
	return s.slice(5);
}

/** Pure: the `heard` call, checked: the words, and where they were said. */
export function parseHeardArgs(argv: string[], now: number): Heard {
	const h: Heard = { t: now, words: "", from: "relayed" };
	const rest: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i] ?? "";
		const k = HEARD_FLAGS[a];
		if (!k) {
			rest.push(a);
			continue;
		}
		const v = argv[++i];
		if (!v) throw Error(`${a} needs a value`);
		(h as Record<string, unknown>)[k] = k === "repo" ? repoOf(v) : v;
	}
	if (rest.length !== 1 || !rest[0]?.trim()) throw Error("heard needs their exact words, as one argument");
	h.words = rest[0];
	return h;
}

/** What the command prints. Throws on a bad call. */
export function run(argv: string[], conf = CONF, now = Date.now()): string {
	const store = defaultStore();
	if (argv[0] === "heard") {
		const mode = parseRulingsConfig(cfg(conf, "rulings")).autoOffer.mode;
		const h = parseHeardArgs(argv.slice(1), now);
		return hearWords(store, mode, h)
			? `heard: the daemon asks the classifier on its next pass (${mode}); nothing is saved without the principal's tap`
			: "not kept: the ruling auto-offer is off (rulings.autoOffer.mode)";
	}
	const a = parseForArgs(argv);
	const list = readRulings(store);
	return a.as === "render" ? renderFor(list, a.target, now) : JSON.stringify(rulingsFor(list, a.target, now), null, 2);
}

export function main(argv: string[] = process.argv.slice(2)) {
	startup();
	try {
		console.log(run(argv));
	} catch (e) {
		console.error(`${(e as Error).message}\n${USAGE}`);
		process.exit(2);
	}
}

if (import.meta.main) main();
