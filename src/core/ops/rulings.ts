/**
 * Standing rulings with IDs (R1, R2, ...), in the database's `rulings` table.
 *
 * A ruling is in force only when its status is "in-force". A proposal (the Steward's own reading of an answer) waits
 * for the principal to confirm it on the rulings page. A rule the principal stated in chat is in force from the start.
 *
 * Hygiene, all in this layer so every writer gets it: recording the same words and decision twice gives the held ruling back; a
 * ruling can carry `expires` (read against a clock, never rewritten), `until` (a note) and `supersedes`; and one that leaves force
 * for a housekeeping reason keeps the reason. See "Rulings" in docs/ARCHITECTURE.md.
 */

import type { Store } from "../store/store.ts";
import { checkOpts, iso, today } from "./rulings-expiry.ts";
import { checkScopeChange, type RulingScope, type ScopeAuthority, widens } from "./rulings-scope.ts";
import {
	adopt,
	applySupersedes,
	checkNoCycle,
	checkSupersedes,
	findHeldIn,
	findReaching,
	inheritedBounds,
	mergeSupersedes,
	newSupersedes,
	promote,
	repeated,
} from "./rulings-supersede.ts";

type RulingStatus = "in-force" | "proposed" | "retired";
type RulingSource = "chat" | "card";
export type RetiredHow = "retired" | "only this once" | "superseded" | "duplicate" | "expired" | "until-closed";
/**
 * The housekeeping reasons a ruling can leave force for. The database keeps them apart from the page's two (retired_reason, migration 11).
 * `repeat` (a restatement of decision-rights.md) was declared and never produced; migration 23 took it out (#178).
 */
export const HOUSEKEEPING: ReadonlySet<RetiredHow> = new Set<RetiredHow>([
	"superseded",
	"duplicate",
	"expired",
	"until-closed",
]);
/** What a new ruling may carry beyond its words and what it decides. */
/** A ruling as it is put in force: what it says and decides, where it came from, how it was stated, and what it is about. */
type RulingInput = {
	words: string;
	decides: string;
	source: RulingSource;
	how: string;
	item?: string;
	opts?: RulingOpts;
	/** Who asks for the scope in `opts.scope`, and the principal's quoted words when it is their act from chat (rulings-scope.ts). */
	by?: ScopeAuthority;
	quoted?: string;
};
export type RulingOpts = {
	expires?: string;
	until?: string;
	supersedes?: string[];
	/** Who the ruling reaches (rulings-scope.ts). Absent: `steward`. */
	scope?: RulingScope;
	/** An issue or PR, `<owner>/<repo>#<n>`: the ruling retires as `until-closed` once it is closed or merged. */
	untilClosed?: string;
};
/**
 * What recording returns: the ruling, flagged `duplicate` when it was already held (no new ruling was written), and on a repeat
 * the ids it named in `supersedes` that the held ruling did not yet replace (`supersedesAdded`): they were added to it.
 * A proposal that repeats a ruling already in force, at no wider a scope, changes nothing (`alreadyInForce`): the ids it named that the
 * ruling does not replace are reported in `supersedesNotAdded`, because only the principal's word changes what is in force.
 */
export type Recorded = Ruling & {
	duplicate?: true;
	supersedesAdded?: string[];
	alreadyInForce?: true;
	supersedesNotAdded?: string[];
};
/** `widened`: on a wider proposal's first line, the narrower rulings it replaces only if, once confirmed, it covers them. */
export type RulingChange = { t: string; what: string; from?: string; widened?: string[] };
/** The time every function here reads, in epoch milliseconds. Tests pass their own; nothing else changes how time is read. */
export type Clock = () => number;
export type Ruling = {
	id: string;
	date: string;
	words: string;
	decides: string;
	source: RulingSource;
	status: RulingStatus;
	confirmed: boolean;
	confirmedAt?: string;
	retiredAt?: string;
	/**
	 * How it left force: "retired" by the principal, "only this once" when it settled one case and stands for nothing more,
	 * "superseded" by a newer ruling, "duplicate" of one that is held, "expired" past its time, or "until-closed" when the issue or
	 * PR it lasted until closed or merged. The last four are housekeeping and carry retiredWhy (and supersededBy).
	 */
	retiredHow?: RetiredHow;
	/** One line on why it left force, for the rulings page. */
	retiredWhy?: string;
	/** The ruling that took its place (a duplicate points at the one kept). */
	supersededBy?: string;
	/** On a ruling that replaces older ones: their ids. They leave force when this one is in force. */
	supersedes?: string[];
	/**
	 * When it stops being in force: an ISO date (through the end of that day, UTC) or an ISO date-time with a zone. Past it,
	 * renderInForce leaves it out and the rulings page marks it expired. The record stays.
	 */
	expires?: string;
	/** A time bound only a person can judge ("until the V2 launch"): shown with the ruling, never enforced. */
	until?: string;
	/** Who it reaches: the Steward alone, builders in one repository too, or every builder (rulings-scope.ts). */
	scope: RulingScope;
	/** The issue or PR it lasts until (`<owner>/<repo>#<n>`): the daemon retires it as `until-closed` when that is confirmed closed or merged. */
	untilClosed?: string;
	/** The queue item it came from, when it was saved while answering one. */
	item?: string;
	history?: RulingChange[];
};

export const readRulings = (store: Store): Ruling[] => store.rulings.list();

/**
 * A read-modify-write in one transaction, so ruling.ts and the page can't lose each other's writes: whatever `fn` changes
 * in the list is saved, and nothing else is touched. The transaction takes the database's write lock when it starts, so the
 * read and the write of two processes never interleave: that is what makes every check made inside `fn` (is this already
 * held? does that id exist?) hold at the moment of the write.
 */
export function updateRulings<T>(store: Store, fn: (list: Ruling[]) => T): T {
	return store.tx(() => {
		const staged = stageRulings(store);
		const out = fn(staged.list);
		staged.commit();
		return out;
	});
}

/**
 * The rulings as a list to change in place, and a `commit` that saves only what changed. For a caller that is already inside a
 * transaction and must decide, between the change and the save, whether to keep it (the page's answer: its one claim comes first).
 */
export function stageRulings(store: Store): { list: Ruling[]; commit: () => void } {
	const list = store.rulings.list();
	const before = new Map(list.map((r) => [r.id, JSON.stringify(r)]));
	return {
		list,
		commit: () => {
			for (const r of list) if (before.get(r.id) !== JSON.stringify(r)) store.rulings.save(r);
		},
	};
}

export const nextId = (list: Ruling[]) => `R${list.reduce((m, r) => Math.max(m, Number(r.id.slice(1)) || 0), 0) + 1}`;
// ---- changes ------------------------------------------------------------------------------------

/**
 * The Steward's ruling from a card answer or its own reading: a proposal, never in force until the principal confirms it.
 * Idempotent in the store: the same words and decision as a live ruling give that ruling back (flagged `duplicate`), never
 * a new id, whoever asks (ruling.ts or the page), because the check and the insert are one transaction. A repeat of a held
 * proposal adds what it names to it (it all waits for the confirm); a repeat of a ruling already in force changes nothing at all
 * (`alreadyInForce`): a proposal is never the principal's word, so it can neither retire a ruling nor change one in force. A repeat
 * that names a wider scope than any held one reaches is not a repeat: it is filed as a new proposal at that scope, which keeps the held
 * one's time bounds and replaces what it covers once the principal confirms it (#183).
 */
export function propose(
	store: Store,
	input: Pick<RulingInput, "words" | "decides" | "item" | "opts">,
	clock: Clock = Date.now,
): Recorded {
	const nowMs = clock();
	return updateRulings(store, (list) => recordProposal(list, input, nowMs));
}

/**
 * In place on `list`: `propose`'s change, saved by the caller inside its own transaction (stageRulings and commit). `how` is the history line of
 * a new proposal: the Steward's by default, or the Decisions view's save (its key is copied into the thread, so its save only proposes).
 */
export function recordProposal(
	list: Ruling[],
	{
		words,
		decides,
		item,
		opts,
		how = "proposed by the Steward",
	}: Pick<RulingInput, "words" | "decides" | "item" | "opts"> & {
		how?: string;
	},
	nowMs: number,
): Recorded {
	const o = checkOpts(opts, nowMs);
	checkSupersedes(list, o);
	const scope = o.scope ?? "steward";
	const { held, narrower } = findReaching(list, { words, decides, want: scope }, nowMs);
	if (held?.status === "in-force") {
		const notAdded = newSupersedes(held, o);
		return {
			...held,
			duplicate: true as const,
			alreadyInForce: true as const,
			...(notAdded.length ? { supersedesNotAdded: notAdded } : {}),
		};
	}
	if (held) {
		checkNoCycle(list, held, newSupersedes(held, o));
		adopt(held, o, nowMs);
		return repeated(held, mergeSupersedes(list, held, o, nowMs));
	}
	// What is named outright, or by a pending proposal this one widens, is replaced whatever the scope confirmed.
	const carried = narrower.filter((x) => x.status === "proposed").flatMap((x) => x.supersedes ?? []);
	const named = [...(o.supersedes ?? []), ...carried];
	const covered = narrower.map((x) => x.id);
	const widened = covered.filter((id) => !named.includes(id));
	const supersedes = [...new Set([...(o.supersedes ?? []), ...covered, ...carried])];
	const r: Ruling = {
		id: nextId(list),
		date: today(nowMs),
		words,
		decides,
		source: "card",
		status: "proposed",
		confirmed: false,
		...(item ? { item } : {}),
		...inheritedBounds(narrower),
		...o,
		...(supersedes.length ? { supersedes } : {}),
		// A proposal may carry any scope: it reaches no one until the principal confirms it, and that is their act.
		scope,
		history: [
			widened.length
				? { t: iso(nowMs), what: `${how}; widens ${widened.join(", ")} to ${scope} when confirmed`, widened }
				: { t: iso(nowMs), what: how },
		],
	};
	list.push(r);
	return r;
}

/** Pure: an in-force ruling, confirmed now, under the next free id of `list`. It is not saved and nothing is checked against `list`. */
export function inForceRuling(
	list: Ruling[],
	{ words, decides, source, how, item, opts, by = "steward", quoted }: RulingInput,
	nowMs: number = Date.now(),
): Ruling {
	const t = iso(nowMs);
	const o = checkOpts(opts, nowMs);
	// A new ruling in force starts from the Steward alone: reaching further is a widening, held to who asks.
	const scope = checkScopeChange("steward", o.scope ?? "steward", { by, ...(quoted !== undefined ? { quoted } : {}) });
	return {
		id: nextId(list),
		date: today(nowMs),
		words,
		decides,
		source,
		status: "in-force",
		confirmed: true,
		confirmedAt: t,
		...(item ? { item } : {}),
		...o,
		scope,
		history: [{ t, what: scope === "steward" ? how : `${how}; scope ${scope}` }],
	};
}

/**
 * Throws when `who` may not put the unconfirmed `held` in force at `scope` (or, with none named, at the scope it was proposed for). A
 * proposal's scope is only a guess: the scope it lands at is a widening from the Steward like any other, whatever the guess was, and from
 * chat it must be said again (their words for the rule are not words for its reach).
 */
function checkPromotion(held: Ruling, scope: RulingScope | undefined, who: { by: ScopeAuthority; quoted?: string }) {
	const to = scope ?? held.scope ?? "steward";
	if (!scope && who.quoted !== undefined && widens("steward", to))
		throw Error(`${held.id} was proposed for ${to}, a scope the Steward guessed: give --scope as their words set it`);
	checkScopeChange("steward", to, who);
}

/**
 * In place on `list`: the ruling these words and this decision are, in force. A live ruling already holding them is that
 * ruling (a held proposal or unconfirmed card answer is put in force and confirmed, a missing expiry is added, anything the
 * restatement supersedes leaves force); otherwise a new one is added. Throws, changing nothing, on a bad option. It saves
 * nothing: the caller saves the list inside its own transaction (updateRulings, or stageRulings and commit).
 */
export function recordInForce(
	list: Ruling[],
	{ words, decides, source, how, item, opts, by = "steward", quoted }: RulingInput,
	nowMs: number = Date.now(),
): Recorded {
	const o = checkOpts(opts, nowMs);
	checkSupersedes(list, o);
	const held = findHeldIn(list, { words, decides, scope: o.scope }, nowMs);
	if (held) {
		checkNoCycle(list, held, newSupersedes(held, o));
		const who = { by, ...(quoted !== undefined ? { quoted } : {}) };
		if (!held.confirmed) checkPromotion(held, o.scope, who);
		// A restatement that names a scope moves the held ruling to it, held to the same rule as any change of scope.
		if (o.scope) rescope(held, o.scope, who, nowMs);
		promote(list, held, `${how} (was not yet confirmed)`, nowMs);
		adopt(held, o, nowMs);
		return repeated(held, mergeSupersedes(list, held, o, nowMs));
	}
	const r = inForceRuling(
		list,
		{ words, decides, source, how, item, opts: o, by, ...(quoted !== undefined ? { quoted } : {}) },
		nowMs,
	);
	list.push(r);
	applySupersedes(list, r, nowMs);
	return r;
}

/**
 * A rule the principal stated in their own words in chat, or one they confirmed on the page: in force at once. Idempotent, as
 * `propose` is: the same words and decision as a live ruling give that ruling back (flagged `duplicate`), and a held proposal
 * is put in force instead of being recorded a second time. `opts.supersedes` takes the rulings it replaces out of force in
 * the same write.
 */
export function addInForce(store: Store, input: RulingInput, clock: Clock = Date.now): Recorded {
	const nowMs = clock();
	return updateRulings(store, (list) => recordInForce(list, input, nowMs));
}

/**
 * In place: `r` moves to scope `to` when `by` may move it there (rulings-scope.ts `checkScopeChange`), with a history line. Throws, changing
 * nothing, when it may not. The same scope changes nothing and writes no line.
 */
export function rescope(
	r: Ruling,
	to: RulingScope,
	who: { by: ScopeAuthority; quoted?: string },
	nowMs: number = Date.now(),
): void {
	const from = r.scope ?? "steward";
	checkScopeChange(from, to, who);
	// A repository's owner/name is matched whatever its capitals: a case-only change is the same scope, kept in the form it was saved in.
	if (from.toLowerCase() === to.toLowerCase()) return;
	const said = who.quoted ? ` (their words: "${who.quoted.trim().slice(0, 200)}")` : "";
	r.history = [...(r.history ?? []), { t: iso(nowMs), what: `scope ${from} -> ${to}, by ${who.by}${said}`, from }];
	r.scope = to;
}
