/**
 * Standing rulings (the rulings table). A ruling the Steward records is a proposal: it is not in force until the principal
 * confirms it on the rulings page. Only a rule the principal stated in their own words in chat goes in force here.
 *
 *   bun src/core/ops/ruling.ts "<their exact words>" "<what it decides>"                 (a proposal)
 *   bun src/core/ops/ruling.ts --stated-in-chat "<their exact words>" "<what it decides>" (in force: they said it as a rule, in chat)
 * Either form takes, before the words:
 *   --expires <ISO date or date-time>   a time-bound ruling: left out of every wake after it, marked expired on the page.
 *                                       A date runs through the end of that day (UTC); a date-time needs a zone (Z or +02:00).
 *   --until "<event>"                   a time bound only a person can judge ("until the V2 launch"); shown, never enforced
 *   --supersedes R32,R16                the rulings this one replaces: they leave force (at once, or when the principal confirms a proposal)
 *   --scope <steward|everywhere|repo:o/n>  who it reaches (default steward). A proposal may carry any scope; one in force that reaches past
 *                                       the Steward needs --stated-in-chat (their quoted words): rulings-scope.ts
 *   --until-closed <owner/repo#n>       it retires by itself (as until-closed) once that issue or PR is closed or merged
 *   --                                  everything after it is the words, even text that starts with "--"
 * Recording the same words and decision as a live ruling adds nothing: it prints the id already held.
 *
 *   bun src/core/ops/ruling.ts list
 *   bun src/core/ops/ruling.ts scope R12 <steward|everywhere|repo:o/n> [--stated-in-chat "<their exact words>"]
 *     narrowing is always allowed; widening needs their own words, quoted (the Steward may propose a scope, never widen one)
 *   bun src/core/ops/ruling.ts reword R12 "<new wording>"
 *     updates a proposed ruling's wording in place (never alters a ruling in force or retired)
 */
import { principal } from "../config/config.ts";
import { startup } from "../config/migrate.ts";
import { defaultStore } from "../store/default-store.ts";
import type { Store } from "../store/store.ts";
import { addInForce, propose, type RulingOpts, readRulings } from "./rulings.ts";
import { scopeRuling } from "./rulings-change.ts";
import { pendingFeedback, rewordProposal } from "./rulings-feedback.ts";
import { parseScope } from "./rulings-scope.ts";

const USAGE =
	'usage: ruling.ts [--stated-in-chat] [--expires <ISO>] [--until "<event>"] [--supersedes R32,R16] [--scope <scope>] [--until-closed <owner/repo#n>] [--] "<their exact words>" "<what it decides>" | list | scope <id> <scope> [--stated-in-chat "<their exact words>"] | reword <id> [--for-feedback <n>] "<new wording>"';

/** The flags that carry a value: what each does to the options. */
const VALUE_FLAGS = new Map<string, (opts: RulingOpts, value: string) => void>([
	[
		"--expires",
		(opts, v) => {
			opts.expires = v;
		},
	],
	[
		"--until",
		(opts, v) => {
			opts.until = v;
		},
	],
	[
		"--supersedes",
		(opts, v) => {
			opts.supersedes = v.split(",");
		},
	],
	[
		"--scope",
		(opts, v) => {
			opts.scope = parseScope(v);
		},
	],
	[
		"--until-closed",
		(opts, v) => {
			opts.untilClosed = v;
		},
	],
]);

/** The value that follows a flag, taken off the front of what is left; throws when there is none. */
function takeValue(rest: string[], flag: string): string {
	const v = rest.shift();
	if (v === undefined) throw Error(`${flag} needs a value`);
	return v;
}

/** Pure: the flags and the two texts of a recording call. Throws on a flag it doesn't know or one missing its value. */
export function parseArgs(argv: string[]): { chat: boolean; opts: RulingOpts; words?: string; decides?: string } {
	let chat = false;
	const opts: RulingOpts = {};
	const rest: string[] = [];
	const todo = [...argv];
	let literal = false; // after a bare "--", everything is words, even text that starts with "--"
	for (let a = todo.shift(); a !== undefined; a = todo.shift()) {
		const setValue = VALUE_FLAGS.get(a);
		if (literal) rest.push(a);
		else if (a === "--") literal = true;
		else if (a === "--stated-in-chat") chat = true;
		else if (setValue) setValue(opts, takeValue(todo, a));
		// A lone word like --expire is a mistyped flag; words that start with "--" have spaces, or come after "--".
		else if (/^--[\w-]+$/.test(a))
			throw Error(`unknown flag ${a} (put their words after "--" if they really start with it)`);
		else rest.push(a);
	}
	return { chat, opts, words: rest[0], decides: rest[1] };
}

/** A recording call whose two texts are present. */
type Recording = { chat: boolean; opts: RulingOpts; words: string; decides: string };

/** The call's flags and texts; a bad flag or a missing text prints the reason and the usage and exits 2. */
function parseOrExit(argv: string[]): Recording {
	let a: ReturnType<typeof parseArgs>;
	try {
		a = parseArgs(argv);
	} catch (e) {
		console.error(`${(e as Error).message}\n${USAGE}`);
		process.exit(2);
	}
	const { words, decides } = a;
	if (!words || !decides) {
		console.error(USAGE);
		process.exit(2);
	}
	return { chat: a.chat, opts: a.opts, words, decides };
}

function printRulings(store: Store) {
	for (const r of readRulings(store))
		console.log(
			`${r.id}\t${r.status}\t${r.source}\t${r.confirmed ? "confirmed" : "unconfirmed"}${r.scope !== "steward" ? `\t${r.scope}` : ""}${r.expires ? `\texpires ${r.expires}` : ""}${r.untilClosed ? `\tuntil ${r.untilClosed} closes` : ""}\t"${r.words}" -> ${r.decides}`,
		);
}

/** Records the words as a ruling in force, and says what happened. */
function recordInChat(store: Store, a: Recording): string {
	const sup = a.opts.supersedes?.length ? a.opts.supersedes.join(", ") : undefined;
	const r = addInForce(store, {
		words: a.words,
		decides: a.decides,
		source: "chat",
		how: `stated by ${principal()} in chat, recorded by the Steward`,
		opts: a.opts,
		// Their words, quoted, are the owner's own act: they may set any scope (rulings-scope.ts).
		by: "owner",
		quoted: a.words,
	});
	return r.duplicate
		? `already recorded as ${r.id} (${r.status}); ${r.supersedesAdded?.length ? `it now also supersedes ${r.supersedesAdded.join(", ")}, retired as superseded now` : "nothing new added"}`
		: `recorded ${r.id}, in force${sup ? `; ${sup} retired as superseded` : ""}`;
}

/** Records the words as a proposal, and says what happened. */
function recordProposal(store: Store, a: Recording): string {
	const sup = a.opts.supersedes?.length ? a.opts.supersedes.join(", ") : undefined;
	const r = propose(store, { words: a.words, decides: a.decides, opts: a.opts });
	const added = r.supersedesAdded?.join(", ");
	if (r.alreadyInForce)
		return `already recorded as ${r.id} (in force); nothing new added${r.supersedesNotAdded?.length ? `. It does not supersede ${r.supersedesNotAdded.join(", ")}: a proposal cannot change a ruling in force; ${principal()} retires or replaces it on the rulings page` : ""}`;
	if (r.duplicate)
		return `already recorded as ${r.id} (${r.status}); ${added ? `it now also supersedes ${added}, ${r.status === "in-force" ? "retired as superseded now" : `retired when ${principal()} confirms it`}` : "nothing new added"}`;
	return `proposed ${r.id}: not in force until ${principal()} confirms it on the rulings page${sup ? `; it retires ${sup} when they do` : ""}`;
}

/** Pure: `scope <id> <scope> [--stated-in-chat "<their words>"]`, checked. Throws on a missing part or a flag it doesn't know. */
export function parseScopeArgs(argv: string[]): { id: string; scope: string; quoted?: string } {
	const [id, scope, ...rest] = argv;
	if (!id || !/^R\d+$/.test(id) || !scope) throw Error("scope needs a ruling id (R12) and a scope");
	if (!rest.length) return { id, scope };
	if (rest[0] !== "--stated-in-chat" || rest.length !== 2)
		throw Error('scope takes only --stated-in-chat "<their exact words>"');
	const quoted = rest[1] ?? "";
	if (!quoted.trim()) throw Error("--stated-in-chat needs their exact words, quoted");
	return { id, scope, quoted };
}

/** Moves a ruling to a new scope: narrowing always; widening only with their quoted words (the owner's act). Says what happened. */
function changeScope(store: Store, argv: string[]): string {
	const a = parseScopeArgs(argv);
	const who = a.quoted !== undefined ? { by: "owner" as const, quoted: a.quoted } : { by: "steward" as const };
	const r = scopeRuling(store, a.id, { scope: a.scope, ...who });
	return `${r.id} now reaches: ${r.scope}`;
}

/** Pure: `reword <id> [--for-feedback <n>] "<new wording>"`, checked. Throws on a missing part or unknown flag. */
export function parseRewordArgs(argv: string[]): { id: string; decides: string; forFeedback?: number } {
	const [id, ...rest] = argv;
	if (!id || !/^R\d+$/.test(id)) throw Error("reword needs a ruling id (R12) and the new wording");
	let forFeedback: number | undefined;
	if (rest[0] === "--for-feedback") {
		const raw = rest[1] ?? "";
		if (!/^[1-9]\d*$/.test(raw)) throw Error("--for-feedback needs a positive integer feedback id");
		forFeedback = Number(raw);
		rest.splice(0, 2);
	}
	if (rest.length !== 1 || !rest[0]?.trim()) throw Error("reword needs non-empty wording");
	return { id, decides: rest[0], ...(forFeedback !== undefined ? { forFeedback } : {}) };
}

/** Updates a proposed ruling's wording in place without putting it in force. Says what happened. */
function rewordProposed(store: Store, argv: string[]): string {
	const a = parseRewordArgs(argv);
	const { ruling, changed } = rewordProposal(
		store,
		a.id,
		a.decides,
		a.forFeedback !== undefined ? { forFeedback: a.forFeedback } : {},
	);
	const stillWaiting = pendingFeedback(ruling);
	const tail = stillWaiting
		? ` (newer feedback${stillWaiting.seq !== undefined ? ` #${stillWaiting.seq}` : ""} is still waiting)`
		: "";
	return changed
		? `reworded ${ruling.id}: still proposed, not in force until ${principal()} confirms it on the rulings page${tail}`
		: `${ruling.id} wording is unchanged (still proposed)${tail}`;
}

export function main(argv: string[] = process.argv.slice(2)) {
	startup();
	const store = defaultStore();
	if (argv[0] === "list") return printRulings(store);
	if (argv[0] === "scope" || argv[0] === "reword") {
		try {
			console.log(argv[0] === "scope" ? changeScope(store, argv.slice(1)) : rewordProposed(store, argv.slice(1)));
		} catch (e) {
			console.error(`${(e as Error).message}\n${USAGE}`);
			process.exit(1);
		}
		return;
	}
	const a = parseOrExit(argv);
	try {
		console.log(a.chat ? recordInChat(store, a) : recordProposal(store, a));
	} catch (e) {
		console.error((e as Error).message);
		process.exit(1);
	}
}

if (import.meta.main) main();
