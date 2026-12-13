/**
 * The ruling auto-offer (#178): when the principal's own words reach Chamberlain (an answer's note, a Direction's text, or words the Steward
 * relays from chat with `chamberlain rulings heard`), the idle-thread classifier's provider is asked one narrow question: does this state a
 * lasting rule for future work, rather than a one-off answer? A yes files a `ruling` question that can wait (`urgent: false`), its
 * `proposedRuling` the principal's exact words, with a guess at the scope and the source item in its details. **It never saves a ruling.**
 * Only the principal's tap on "Save as a ruling" does that.
 *
 *   - Off by default (`rulings.autoOffer.mode: "off"`, src/core/config/rulings-config.ts). Off, nothing is heard (the page writes nothing)
 *     and the daemon's pass makes no model call. With the classifier's provider `"none"` it is off whatever the mode says.
 *   - It adds no inference path: the provider, the text-leaves-the-machine switch, the redaction and the daily budget are the idle-thread
 *     classifier's own (`sweep.idleParents.classifier`, src/core/classifier/).
 *   - `shadow` records each verdict (a log event and a short list in the state table: the probability, never the words) and files nothing.
 *   - Before filing, the existing hygiene: words already held as a live ruling, already offered on an open ruling question (the weekly
 *     distillation's proposals, #122, are those), or offered before and declined or dismissed, are skipped; then the settled check, as
 *     ask.ts runs it.
 *
 * The page hears in the web process, which only writes the words to the state table; the daemon's housekeeping pass does the asking.
 */

import type { Bank } from "../classifier/bank.ts";
import { buildProvider } from "../classifier/classify.ts";
import { countUsage, inBudgetLane, readDailyUsage, type UsageRun, utcDayStart } from "../classifier/classify-budget.ts";
import { short } from "../classifier/classify-shared.ts";
import { type ClassifierConfig, lastMessageOnly, SENDS_TEXT } from "../classifier/config.ts";
import { type Provider, ProviderError } from "../classifier/providers.ts";
import { buildState, type HookRunner, runRedactHook, type SentState } from "../classifier/state.ts";
import type { AutoOfferMode } from "../config/rulings-config.ts";
import { askQuestion, newItemId, type Question, questionStates } from "../items/questions.ts";
import { findSettled } from "../items/settled.ts";
import { isDecline } from "../items/settled-records.ts";
import type { Log } from "../log.ts";
import type { Store } from "../store/store.ts";
import { readRulings } from "./rulings.ts";
import type { RulingScope } from "./rulings-scope.ts";
import { sameText } from "./rulings-supersede.ts";

/** Where the principal's words came from. */
type HeardFrom = "answer-note" | "direction" | "relayed";
/** Words heard and not yet asked about, with what they were said on (for the offer's details and its scope guess). */
export type Heard = {
	t: number;
	words: string;
	from: HeardFrom;
	item?: string;
	repo?: string;
	thread?: string;
	server?: string;
	threadId?: string;
};
/** One verdict, as shadow and live both record it: never the words, only where they came from and what was decided. */
type OfferVerdict = {
	t: number;
	from: HeardFrom;
	item?: string;
	mode: "shadow" | "live";
	p: number;
	rule: boolean;
	outcome: "recorded" | "filed" | "skipped" | "one-off";
	why?: string;
	filed?: string;
};

export const HEARD_KEY = "ruling-offer:heard";
export const VERDICTS_KEY = "ruling-offer:verdicts";
/** How many heard entries wait at most (the oldest go first), and how many verdicts are kept. */
const MAX_HEARD = 50;
const MAX_VERDICTS = 100;
/**
 * The longest words heard: as long as the longest note or Direction the server takes, so a proposed ruling is always the whole of what
 * was said. Longer words are not heard at all, never cut (a cut could drop a qualification). The classifier gets its own cut (send.lastChars).
 */
const MAX_WORDS = 4000;

/** The one question, in the classifier's bank shape. `fires` is unused here: the probability alone decides. */
const LASTING_RULE_ID = "lasting_rule";
const OFFER_BANK: Bank = [
	{
		id: LASTING_RULE_ID,
		ask: "`last_message` is something a person wrote to their assistant. Does it state a lasting rule for future work, rather than a one-off answer about the case at hand?",
		yes: "It sets a standing rule, preference or policy meant to apply next time too. Examples: 'from now on always use bun', 'never merge on a Friday', 'for this repo, squash every PR'.",
		no: "It answers only this case, or gives one instruction for now. Examples: 'yes, ship it', 'try the second option', 'hold this until Monday'.",
		fires: "settle",
		rules: [
			"\\b(from now on|going forward|in (the )?future|every time|whenever|always|never|as a rule|by default|standing rule)\\b",
		],
	},
];

/**
 * Remembers the principal's words for the next pass, when the auto-offer is on. Off, it writes nothing and returns false. The words are
 * trimmed and cut; empty words are not kept. The oldest entry goes when the list is full. Never throws: a failure is logged.
 */
export function hearWords(store: Store, mode: AutoOfferMode, h: Heard, log?: Log): boolean {
	if (mode === "off") return false;
	const words = h.words.trim();
	if (!words || words.length > MAX_WORDS) return false;
	try {
		store.state.update<Heard[]>(HEARD_KEY, (prior) => [...(prior ?? []), { ...h, words }].slice(-MAX_HEARD));
		return true;
	} catch (e) {
		log?.("classifier-error", { error: `the ruling offer could not keep words: ${short(e)}` });
		return false;
	}
}

export type OfferDeps = {
	store: Store;
	conf: string;
	log: Log;
	now: number;
	mode: AutoOfferMode;
	classifier: ClassifierConfig;
	/** Test seam: the provider for a config. Production builds the classifier's own (`buildProvider`). */
	provider?: (c: ClassifierConfig, conf: string) => Provider;
	/** Test seam: how the redaction hook runs. */
	hook?: HookRunner;
};
export type OfferResult = { asked: number; verdicts: OfferVerdict[] };

/** The state one heard entry sends: its words as `last_message` and nothing else, redacted as the classifier redacts when text leaves. */
async function stateOf(d: OfferDeps, h: Heard, sends: boolean): Promise<SentState> {
	const c = d.classifier;
	const t = { title: "", lastMessage: h.words, previous: { from: "none" as const, text: "" } };
	let state = buildState(t, lastMessageOnly(c), sends && c.redact.builtin).state;
	if (sends && c.redact.command) state = await runRedactHook(c.redact.command, state, d.hook);
	return state;
}

/** Pure: a guess at the scope, for the page's picker to start from: everywhere when the words say so, else their repository, else the Steward. */
function guessScope(h: Pick<Heard, "words" | "repo">): RulingScope {
	if (/\b(every|all|any) (repo|repositor|project|thread|builder)/i.test(h.words) || /\beverywhere\b/i.test(h.words))
		return "everywhere";
	return h.repo ? `repo:${h.repo}` : "steward";
}

const FROM_TEXT: Record<HeardFrom, string> = {
	"answer-note": "the note on an answer",
	direction: "a Direction",
	relayed: "words relayed from chat",
};

/** Pure: the `ruling` question for heard words: can wait, the exact words as the proposed ruling, no recommendation (it never batches). */
export function offerQuestion(h: Heard, now: number, id: string = newItemId()): Question {
	const clip = h.words.length > 90 ? `${h.words.slice(0, 87)}...` : h.words;
	return {
		id,
		kind: "ruling",
		title: `Keep this as a standing rule? "${clip}"`,
		context: [
			`- You wrote this in ${FROM_TEXT[h.from]}${h.item ? ` (${h.item})` : ""}, and it reads like a rule for later work, not a one-off answer.`,
			"- Nothing is saved unless you tick Save as a ruling below; pick the scope it should reach.",
			"- Choose No if it was meant for that case only.",
		].join("\n"),
		details: `Auto-offered by Chamberlain (rulings.autoOffer). Source: ${h.from}${h.item ? ` on ${h.item}` : ""}${h.threadId ? `, thread ${h.threadId}` : ""}.`,
		options: [
			{ label: "Yes, it stands", detail: "Tick Save as a ruling to put it in force" },
			{ label: "No, only that case" },
		],
		proposedRuling: h.words,
		proposedScope: guessScope(h),
		thread: h.thread ?? "Chamberlain",
		server: h.server ?? "chamberlain",
		...(h.threadId ? { threadId: h.threadId } : {}),
		...(h.repo ? { repo: h.repo } : {}),
		urgent: false,
		createdAt: new Date(now).toISOString(),
	};
}

/** Why heard words are not offered (already a ruling, already offered, settled), or undefined when they may be. */
function offerProblem(store: Store, q: Question, now: number): string | undefined {
	const words = q.proposedRuling ?? "";
	const held = readRulings(store).find(
		(r) => r.status !== "retired" && (sameText(r.words, words) || sameText(r.decides, words)),
	);
	if (held) return `already held as ${held.id}`;
	for (const o of questionStates(store).values()) {
		if (!o.proposedRuling || !sameText(o.proposedRuling, words)) continue;
		if (o.status === "open") return `already offered on ${o.id}`;
		// The same rule's words, offered before and turned down: the principal's No (or dismissal) stands, so it is not put to them again.
		if (o.status === "dismissed") return `already dismissed on ${o.id}`;
		if (isDecline(o)) return `already declined on ${o.id}`;
	}
	// Matched on the rule's own words: the offer's title and context are the same boilerplate for every offer.
	const { matches } = findSettled(store, { title: words }, undefined, () => now);
	const m = matches[0];
	return m ? `settled: ${m.source} ${m.id}` : undefined;
}

/** Files the offer for `h` unless the hygiene says not to. The question's id, or why it was skipped. */
function fileOffer(store: Store, h: Heard, now: number, newId?: () => string): { filed: string } | { why: string } {
	const q = offerQuestion(h, now, newId?.());
	const why = offerProblem(store, q, now);
	if (why) return { why };
	askQuestion(store, q, now);
	return { filed: q.id };
}

/** Why no more calls may start under the classifier's budget, or undefined while it holds. */
function overBudget(d: OfferDeps, run: OfferRun, used: { calls: number; usd: number }, n: number) {
	const { budget } = d.classifier;
	if (n >= budget.maxPerRun) return "maxPerRun";
	if (run.sends && used.calls + n >= budget.maxCallsPerDay) return "maxCallsPerDay";
	if (run.sends && used.usd + run.spent >= budget.maxUsdPerDay) return "maxUsdPerDay";
	return undefined;
}

/** One pass's provider, its daily-count handle, and what it has spent. */
type OfferRun = UsageRun & { provider: Provider; spent: number };

/** Asks about one heard entry and acts on the verdict. Throws on a provider or redaction failure (the caller records it). */
async function judge(d: OfferDeps, run: OfferRun, h: Heard): Promise<OfferVerdict> {
	const state = await stateOf(d, h, run.sends);
	countUsage(run, 1, 0);
	const spend = (usd: number | undefined) => {
		if (!usd) return;
		run.spent += usd;
		countUsage(run, 0, usd);
	};
	let r: Awaited<ReturnType<Provider["classify"]>>;
	try {
		r = await run.provider.classify(state, OFFER_BANK);
	} catch (e) {
		// A failed call can still have been billed: its cost counts against the day, as the idle classifier counts it.
		if (e instanceof ProviderError) spend(e.usage.costUsd);
		throw e;
	}
	spend(r.costUsd);
	const p = r.answers[LASTING_RULE_ID] ?? 0;
	const t = d.classifier.thresholds;
	const rule = p >= (t[LASTING_RULE_ID] ?? t.default ?? 0.5);
	const mode = d.mode === "live" ? "live" : "shadow";
	const base = { t: d.now, from: h.from, ...(h.item ? { item: h.item } : {}), mode, p, rule } as const;
	if (!rule) return { ...base, outcome: "one-off" };
	if (mode === "shadow") return { ...base, outcome: "recorded" };
	const f = fileOffer(d.store, h, d.now);
	return "filed" in f ? { ...base, outcome: "filed", filed: f.filed } : { ...base, outcome: "skipped", why: f.why };
}

/** Takes the processed entries off the heard list (others may have been added meanwhile) and keeps the verdicts. */
function settle(d: OfferDeps, done: Heard[], verdicts: OfferVerdict[]) {
	const gone = new Set(done.map((h) => `${h.t}\u0000${h.words}`));
	d.store.state.update<Heard[]>(HEARD_KEY, (prior) => (prior ?? []).filter((h) => !gone.has(`${h.t}\u0000${h.words}`)));
	if (verdicts.length)
		d.store.state.update<OfferVerdict[]>(VERDICTS_KEY, (prior) => [...(prior ?? []), ...verdicts].slice(-MAX_VERDICTS));
}

/** The provider for this pass, or undefined (logged) when it cannot be made. */
function providerFor(d: OfferDeps): Provider | undefined {
	try {
		return (d.provider ?? buildProvider)(d.classifier, d.conf);
	} catch (e) {
		d.log("classifier-error", { error: `the ruling offer could not start: ${short(e)}` });
		return undefined;
	}
}

/**
 * One pass, from the daemon's housekeeping: every heard entry, oldest first, within the classifier's budget (what the budget leaves waits
 * for a later pass). Off (the mode, or the classifier's provider `"none"`) it makes no call and reads nothing but the mode. Never throws.
 */
export async function offerRulingsPass(d: OfferDeps): Promise<OfferResult> {
	const out: OfferResult = { asked: 0, verdicts: [] };
	if (d.mode === "off" || d.classifier.provider === "none") return out;
	if (!d.store.state.get<Heard[]>(HEARD_KEY)?.length) return out;
	return inBudgetLane(() => offerNow(d, out));
}

/** offerRulingsPass's pass, inside the budget lane it shares with the idle classifier. */
async function offerNow(d: OfferDeps, out: OfferResult): Promise<OfferResult> {
	const heard = d.store.state.get<Heard[]>(HEARD_KEY) ?? [];
	if (!heard.length) return out;
	const provider = providerFor(d);
	if (!provider) return out;
	const run: OfferRun = {
		provider,
		spent: 0,
		sends: SENDS_TEXT.includes(d.classifier.provider),
		day: new Date(utcDayStart(d.now)).toISOString().slice(0, 10),
		d: { store: d.store, log: d.log, now: d.now },
	};
	const used = readDailyUsage(run);
	const done: Heard[] = [];
	for (const h of heard) {
		if (overBudget(d, run, used, out.asked)) break;
		out.asked++;
		done.push(h);
		try {
			const v = await judge(d, run, h);
			out.verdicts.push(v);
			d.log("ruling-offer", { mode: v.mode, outcome: v.outcome, pct: Math.round(v.p * 100), from: v.from });
		} catch (e) {
			// An unknown verdict files nothing: the words are dropped, never offered on a guess.
			d.log("classifier-error", { error: `the ruling offer could not ask: ${short(e)}` });
		}
	}
	settle(d, done, out.verdicts);
	return out;
}
