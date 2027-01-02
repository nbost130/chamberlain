/**
 * Ask the principal one question through the decision queue. It records the question in the database (~/.local/state/chamberlain/chamberlain.db), copies its
 * evidence under ~/.local/state/chamberlain/evidence/<id>/, and shows it where the operator reads through the adapter's `post`
 * (for T3, the pinned Decisions thread, never a card), so the question shows in both places until one of them answers it.
 *
 *   bun src/ask.ts '<json>'        or   bun src/ask.ts - < item.json
 *
 * JSON: {kind: "only-you"|"product"|"ruling"|"idea"|"review", title, context, details?, options: [{label, detail, route?: "thread"|"steward",
 *        relay?, tradeoffs?: {"<concern>": "high"|"medium"|"low"}}], recommended?: index, proposedRuling?, proposedExpires?,
 *        evidence?: [{type: "image"|"video"|"link", path|url, caption}], thread, server, threadId?, repo?, route?: "thread"|"steward",
 *        blocks?, tag?, secret?, urgent?, notSettled?, risk?: {blast, behavior, undo, evidence, sensitivity, novelty, deps},
 *        recommendation?: {action: "approve"|"reject"|"modify", why, modify?}, id?: "<an open question's id>",
 *        supersedes?: ["Q-..."], closesWith?: {pr: "owner/repo#n"} | {issue: "owner/repo#n"}}
 * `kind: "review"` is a look at work that already merged (the act-first PR review cards): nobody waits on it, so it has its own list
 * and tab, is never counted as waiting in the Decisions title (the title adds "· N reviews" beside the waiting count), is never urgent, and
 * may not be an approval, a secret or carry a flagged risk.
 * `supersedes` names the open questions this one replaces: each must be open, in the same thread (server and thread) and a compatible kind
 * (a decision may only replace a decision, an idea an idea, a review a review). They close quietly, in the same step, as superseded by this
 * one; nobody is woken. Without it, the same thread's open question that is plainly the same question (same pull-request numbers, strongly
 * overlapping title, a compatible kind; never a secret or a card pointer) is replaced the same way, and this prints which. `"supersedes": []`
 * replaces nothing and turns that match off.
 * `closesWith` names the pull request or issue that makes this question moot: when the daemon sees it merged or closed it closes the
 * question quietly (and any hold that names it), as it does a hold whose ref is done.
 * `id` asks that open question again: it replaces its `risk` and `recommendation` and nothing else, so send the same kind, tag, title,
 * context, details and options (changed ones are refused); evidence and the rest stay as first filed.
 * An approval (tag Approval, Release, Deploy or Review, an ask that points at a pull request, or one whose title or context question asks
 * to merge, approve, release or deploy a PR or ref) must carry `risk`: all seven
 * dimensions, each {level: "low"|"medium"|"high", why: one line of at most 100 characters} (the level words: RISK_WORDS in
 * src/core/items/risk.ts, docs/CONFIGURATION.md "Risk radar"). There is no overall score. An idea or a secret may not carry one. When
 * undo, sensitivity or evidence is high, or two or more are high, the item is flagged: always urgent, chipped, and first in its kind,
 * and it must carry `recommendation` (why: 1-200 characters; `modify`, what to change, is required when the action is modify).
 * Every option must be one the principal would seriously consider: it gets something the others do not and gives something up; its
 * label or its tradeoff row says both. Ask only for their part (what they want, a consent, a sign-in): what the crew already decided
 * is a fact in context, never a button. `tradeoffs`, when any option has them, must be on every option with the same 2-5 concerns;
 * identical rows, and two options with one label, are refused.
 * `urgent: false` marks a question that can wait: it is recorded and listed on the queue page below the urgent ones, but
 * nothing is posted where the operator reads, so no notification goes out. Leave it off and the question is urgent.
 * An approval (tag "Approval") or a secret (`secret: true` or tag "Secret") is ALWAYS urgent: `urgent: false` on one is
 * ignored, with a note on stderr, and the question is filed and posted as urgent.
 * Before it records anything, ask.ts looks the question up in what the principal already settled (answered questions,
 * rulings in force or retired, the Steward's decision log; src/core/items/settled.ts). A match is refused with exit 2 and one line
 * per match saying what it matched on: act on that answer instead. If it is truly a different question, add
 * `"notSettled": "<why>"`; the reason is stored on the question.
 * `proposedExpires` (an ISO date, or a date-time with a zone) makes the proposed ruling time-bound: if the principal saves it, it
 * drops out of every wake after that moment and the rulings page marks it expired. Give it whenever the ruling is about one run,
 * one launch or one week; leave it off only for a rule meant to stand.
 * Routing is per option and defaults to "steward". An option with `route: "thread"` and its `relay` text (the exact
 * instruction the thread gets) goes straight to `threadId` when the principal picks it with no note: use it for a simple
 * step the thread can carry out alone, like a product or design pick or leave for its own next step. Keep "steward" for
 * anything complex or needing oversight (a gate, a release, a "hold" or "no" that needs re-planning). A note from the
 * principal, or a thread send that fails, always comes to the Steward as an answer wake.
 * A thread asking about its own work sets `"route": "thread"` on the item instead: every option without a route of its own then goes
 * straight back to `threadId`, its relay text defaulting to "Carry on with this choice." when it gives none. A plain pick then costs the
 * Steward no turn at all. Mark the odd option that needs oversight `"route": "steward"`.
 * Write 3 or 4 short plain-English `context` bullets with "- ": what it is, why it stopped, and what each button does.
 * Put technical references in `details` (input alias `technicalRef`), up to 4,000 characters; secret questions cannot have it.
 * Prints the item ID. A secret item posts no card: its value is entered in its own thread, never on a card or the page.
 * A secret (`secret: true` or tag "Secret") with options, or without a `threadId`, is refused before anything is recorded:
 * file a non-secret choice question first, then a secret request in that thread.
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { basename, extname } from "node:path";
import { homeAdapter } from "./adapters/index.ts";
import { IMAGE, parseAsk, VIDEO, warnReadability } from "./ask-parse.ts";
import type { Adapter, PostResult } from "./core/adapter/adapter.ts";
import { CONF, STATE } from "./core/config/config.ts";
import { parseIdeas } from "./core/config/ideas-config.ts";
import { cfg } from "./core/config/layout.ts";
import { startup } from "./core/config/migrate.ts";
import { ideaCapProblem } from "./core/items/ideas.ts";
import { closeQuestionQuietly } from "./core/items/question-close.ts";
import {
	askQuestion,
	type Evidence,
	evidenceRoot,
	isUrgent,
	newItemId,
	QUEUE,
	type Question,
	reviseDeclaration,
} from "./core/items/questions.ts";
import { findSettled, refusalLines } from "./core/items/settled.ts";
import { supersedeTargets } from "./core/items/supersede.ts";
import { readViewKey } from "./core/ops/capability.ts";
import { defaultStore } from "./core/store/default-store.ts";
import type { Store } from "./core/store/store.ts";

export { newItemId };

/** Staging error for a missing/non-file path. A secret ask never includes the path. */
function notRegularFile(i: number, path: string, secret: boolean): Error {
	return Error(
		secret ? `ask: evidence ${i + 1} is not a regular file` : `ask: evidence ${i + 1} is not a regular file: ${path}`,
	);
}

/** One piece of evidence: a link as it is, a file copied into `dir` under a safe name. A secret never puts the path in the error. */
function stageOne(e: Evidence, i: number, ctx: { dir: string; used: Set<string>; secret: boolean }): Evidence {
	if (e.type === "link") return e;
	if (e.path === undefined) throw Error(`ask: evidence ${i + 1} needs a path`);
	const src = e.path.replace(/^~(?=\/)/, process.env.HOME ?? "");
	if (!existsSync(src) || !lstatSync(src).isFile()) throw notRegularFile(i, e.path, ctx.secret);
	const ext = extname(src).toLowerCase();
	if (!(e.type === "image" ? IMAGE : VIDEO).has(ext))
		throw Error(`ask: evidence ${i + 1} must be ${e.type === "image" ? "png, jpg, gif or webp" : "mp4, webm or mov"}`);
	let name =
		basename(src)
			.replace(/[^A-Za-z0-9._-]/g, "_")
			.replace(/^\.+/, "") || `file${ext}`;
	if (ctx.used.has(name)) name = `${i + 1}-${name}`;
	ctx.used.add(name);
	mkdirSync(ctx.dir, { recursive: true, mode: 0o700 });
	copyFileSync(src, `${ctx.dir}/${name}`);
	return { ...e, path: name };
}

/**
 * Copies each image or video into the item's own evidence folder and rewrites its path to the bare file name, which
 * is all the page serves. A file that is missing, not a regular file, or not an image or video fails the ask.
 * A secret ask's staging error never includes the evidence path.
 */
export function stageEvidence(item: Question, state = STATE): Question {
	if (!item.evidence?.length) return item;
	const ctx = {
		dir: `${evidenceRoot(state)}/${item.id}`,
		used: new Set<string>(),
		secret: item.secret === true,
	};
	return { ...item, evidence: item.evidence.map((e, i) => stageOne(e, i, ctx)) };
}

/** The queue page's base URL from web.json, or undefined when the page is not configured (then no inline view). */
export function queueBase(conf = CONF): string | undefined {
	try {
		const w = (cfg(conf, "web") ?? {}) as {
			host?: string;
			port?: number;
			publicBase?: string;
		};
		// An https base (tailscale serve) wins: T3 on the phone may load over its https relay, which blocks a plain-http script.
		if (typeof w.publicBase === "string" && /^https:\/\/[^/\s]+$/.test(w.publicBase)) return w.publicBase;
		if (!w.host || !w.port) return undefined;
		return `http://${w.host.includes(":") ? `[${w.host}]` : w.host}:${w.port}`;
	} catch {
		// EMPTY_CATCH_OK: no readable web.json means the page is not set up; the card is then sent without an inline view.
		return undefined;
	}
}

/** True when the queue server answers for inline.js now; otherwise the question goes out as a plain card. */
export async function queueUp(base: string, timeoutMs = 3000): Promise<boolean> {
	try {
		return (await fetch(`${base}/inline.js`, { signal: AbortSignal.timeout(timeoutMs) })).ok; // the server serves static files on GET only
	} catch {
		// EMPTY_CATCH_OK: an unreachable queue server just means the card goes out without the inline view.
		return false;
	}
}

/** Refuses (exit 2, one line per match) a question the principal has already settled. */
function settledProblem(store: Store, q: Question, ideaDeclineDays?: number, now = Date.now()): string | undefined {
	if (q.notSettled) return;
	const { matches, skipped } = findSettled(
		store,
		{ title: q.title, context: q.context, details: q.details, thread: q.thread, ideaDeclineDays },
		undefined,
		() => now,
	);
	for (const k of skipped) console.error(`ask.ts: the settled check could not read ${k}`);
	if (!matches.length) return;
	return refusalLines("ask.ts", matches, 'add "notSettled": "<why this is a different question>" to the JSON').join(
		"\n",
	);
}

type Filing = { item: Question; raised?: boolean; superseded?: string[] } | { error: string };

/**
 * Records the question and, in the same transaction, closes (quietly, no wake) the open questions it replaces
 * (src/core/items/supersede.ts). A list that names one it may not, refuses the ask before anything is recorded or staged.
 */
function recordQuestion(store: Store, q: Question, now: number): Filing {
	return store.tx((): Filing => {
		if (store.items.get(QUEUE, q.id)) return { item: q };
		const targets = supersedeTargets(store, q);
		if ("error" in targets) return targets;
		const { supersedes: _named, ...rest } = stageEvidence(q);
		const item: Question = targets.ids.length ? { ...rest, supersedes: targets.ids } : rest;
		askQuestion(store, item, now);
		for (const id of targets.ids)
			closeQuestionQuietly(store, id, { how: `Superseded by ${item.id}`, supersededBy: item.id, now: new Date(now) });
		return { item, ...(targets.ids.length ? { superseded: targets.ids } : {}) };
	});
}

/**
 * Records a question, or with `revising` replaces the declaration on the open one with its id. An idea's caps, its lookup and its insert
 * share one write lock, so two asks cannot both take the last slot.
 */
export function fileQuestion(store: Store, q: Question, revising = false): Filing {
	if (revising)
		return q.supersedes === undefined
			? reviseDeclaration(store, q)
			: { error: 'ask: "supersedes" does not apply when an open question is asked again ("id")' };
	if (q.kind !== "idea") {
		const error = settledProblem(store, q);
		return error ? { error } : recordQuestion(store, q, Date.parse(q.createdAt));
	}
	const config = parseIdeas(cfg(CONF, "ideas"));
	return store.tx(() => {
		const now = Date.now();
		const error = ideaCapProblem(store, q, config, now) ?? settledProblem(store, q, config.declineDays, now);
		return error ? { error } : recordQuestion(store, { ...q, createdAt: new Date(now).toISOString() }, now);
	});
}

/** The view key for the view's script address, or undefined, with the reason on stderr: a key that cannot be read (a wrong mode) or is missing never makes a link that would not work. */
function viewKeyOrNotice(): string | undefined {
	let key: string | undefined;
	try {
		key = readViewKey(CONF);
	} catch (e) {
		console.error(
			`the view key could not be read (${String((e as Error).message).slice(0, 120)}); posting a notice instead of the view`,
		);
	}
	if (!key)
		console.error(
			"the page has no view key yet: start the page (chamberlain web); posting a notice instead of the view",
		);
	return key;
}

/** The queue page's address and key for the card's inline view, each undefined unless the page answers now and has a key. */
export async function inlineView(): Promise<{ queueUrl: string | undefined; capability: string | undefined }> {
	const base = queueBase();
	const up = base !== undefined && (await queueUp(base));
	// The view's script address carries the VIEW key, never the page's key (a post is copied into the thread). The page makes it when it
	// starts, so a page that answers has one.
	const key = up ? viewKeyOrNotice() : undefined;
	const inline = up && key !== undefined;
	return { queueUrl: inline ? base : undefined, capability: inline ? key : undefined };
}

/**
 * Shows a question where the operator reads, through the adapter: the pinned view when the page answers and has a key, else a one-line
 * notice. The daemon uses it too, when a snoozed urgent question returns (src/core/items/snooze.ts).
 */
export async function postQuestion(item: Question, adapter: Adapter): Promise<PostResult> {
	return adapter.post(item, await inlineView());
}

const POSTED: Record<PostResult["where"], string> = {
	view: "shown where the operator reads",
	notice: "the operator got a one-line notice, not the live view",
	page: "this server has no channel for a notice, so it waits on the page",
};

/** Posts the question where the operator reads and says where it went. */
async function postAndReport(item: Question): Promise<void> {
	const { adapter } = homeAdapter({ conf: CONF, state: STATE });
	const card = await postQuestion(item, adapter);
	if (!card.ok) {
		console.error(`${item.id} is on the queue page. Decisions post: ${card.detail}`);
		process.exit(1);
	}
	console.log(`${item.id} (on the queue page; ${POSTED[card.where]})`);
	// The index counts from 0; echo the label so a 1-based slip is seen at once (2026-11-11: five questions preselected the wrong option).
	if (item.recommended !== undefined)
		console.log(`recommended (preselected): ${item.options[item.recommended]?.label}`);
}

export async function main(argv: string[] = process.argv.slice(2)) {
	startup();
	const arg = argv[0];
	if (!arg) {
		console.error("usage: ask.ts '<json>' | ask.ts - < item.json");
		process.exit(2);
	}
	const raw = JSON.parse(arg === "-" ? await Bun.stdin.text() : arg);
	// An "id" asks an open question again; parseAsk checks the whole of it as it would a new one.
	const id: unknown = raw?.id ?? undefined;
	if (id !== undefined && typeof id !== "string") throw Error('ask: "id" must be the id of an open question');
	const parsed = parseAsk(raw, id ?? newItemId());
	warnReadability(parsed, console.error);
	const store = defaultStore();
	const filed = fileQuestion(store, parsed, id !== undefined);
	if ("error" in filed) {
		console.error(filed.error);
		process.exit(2);
	}
	const { item } = filed;
	if (filed.superseded?.length)
		console.log(
			`superseded ${filed.superseded.join(", ")}: closed quietly, nobody was woken (they stay in Recent as dismissed)`,
		);
	if (id !== undefined && !filed.raised) {
		console.log(`${item.id} (risk declaration and recommendation replaced; no new notification)`);
		return;
	}
	if (item.secret) {
		console.log(`${item.id} (secret: on the page as a link to its thread; no card)`);
		return;
	}
	// A non-urgent question is on the page and nowhere else: the post is the only notification a new question sends.
	if (!isUrgent(item)) {
		console.log(`${item.id} (on the queue page, not urgent: no notification sent)`);
		return;
	}
	await postAndReport(item);
}

if (import.meta.main)
	main().catch((e) => {
		console.error(String(e instanceof Error ? e.message : e));
		process.exit(1);
	});
