/**
 * The decision queue. A question is an item of the one item system (source "queue", kind "question", key its Q-id) with
 * its answer flow attached: the one-wake claim (`claims`), the direct send to its thread (`relays`) and its evidence
 * rows. ask.ts, the page and the daemon all write through the Store, so none rewrites another's lines. What a question
 * looks like now is composed from those rows (`questionStates`).
 */

import { randomBytes } from "node:crypto";
import { type Recommendation, type RiskDeclaration, riskFlag } from "../../risk/index.ts";
import { ledgerEvents } from "../obs/ledger.ts";
import type { RulingScope } from "../ops/rulings-scope.ts";
import type { ClaimRecord, EvidenceRow, Item, RelayRecord, Store } from "../store/store.ts";
import { isBlockingKind, type Kind, type QuestionStatus, quietClose, statusOf } from "./question-kinds.ts";
import type { Tradeoffs } from "./tradeoffs.ts";

export { compatibleKinds, isBlockingKind, KINDS, type Kind } from "./question-kinds.ts";

/**
 * `route: "thread"` sends this option straight to the item's thread, as its `relay` text, when the principal picks it with no
 * note; anything else goes to the Steward as an answer wake. Default "steward".
 */
export type Option = {
	label: string;
	detail?: string;
	route?: "thread" | "steward";
	relay?: string;
	/** How well this option serves each concern the choice turns on (./tradeoffs.ts); every option has the same concerns, or none has any. */
	tradeoffs?: Tradeoffs;
};
export type Evidence = { type: "image" | "video" | "link"; path?: string; url?: string; caption?: string };
export type Question = {
	id: string;
	kind: Kind;
	title: string;
	context: string;
	/** Plain text audit references shown behind a collapsed Details toggle. */
	details?: string;
	options: Option[];
	recommended?: number;
	proposedRuling?: string;
	/** An ISO date or date-time the proposed ruling stops being in force; omitted for a standing one. */
	proposedExpires?: string;
	/** Who the proposed ruling should reach, as the asker guesses it (src/core/ops/rulings-scope.ts); the page's scope picker starts there. */
	proposedScope?: RulingScope;
	evidence?: Evidence[];
	thread: string;
	server: string;
	threadId?: string;
	/** Repository scope for decision metrics, when known. */
	repo?: string;
	blocks?: string;
	/** A short chip on the list: Deploy, Secret, Review, Release. */
	tag?: string;
	/**
	 * The seven-dimension risk declaration an approval carries (./risk.ts). Never summed into one score; a declaration that crosses the
	 * flag rule makes the item always urgent and sorts it first in its kind. A revision of the item replaces it with the payload.
	 */
	risk?: RiskDeclaration;
	/** What the asker recommends: approve, reject or modify (with what to change), and why. Required when `risk` is flagged. */
	recommendation?: Recommendation;
	/** A secret is answered in its own thread, never on the page. */
	secret?: boolean;
	/**
	 * `false` marks a question that can wait: it is recorded and listed below every urgent one, and nothing is posted where
	 * the operator reads, so no notification goes out. Absent means urgent, so every question asked before this field is unchanged.
	 */
	urgent?: false;
	/** Why this was asked although a settled record matched it (ask.ts `notSettled`). Kept for the audit. */
	notSettled?: string;
	/**
	 * The backend request ID of the card this question points to (the daemon's hold for an approval, secret or link card,
	 * src/core/items/card-hold.ts). The question is answered on that card, and closes when the card leaves its thread.
	 */
	cardRequest?: string;
	/** The open questions this one replaced when filed (src/core/items/supersede.ts); they closed quietly, superseded by it. */
	supersedes?: string[];
	/** The pull request or issue (`owner/repo#n`) whose merge or close makes this question moot: the daemon then closes it quietly. */
	closesWith?: { pr?: string; issue?: string };
	createdAt: string;
};

/**
 * What an answer is when no option was chosen: `direction` is a note and no option (an answer, so the Steward reads it), `dismissed`
 * is "already handled / no longer needed" (not an answer: it settles nothing). Both carry `choice: -1`.
 */
export type AnswerKind = "direction" | "dismissed";
/**
 * The key a write on the page was made with: the page's own key (its cookie, or the key itself) or the VIEW key the Decisions view holds
 * (src/web/view-key.ts). Recorded with every answer, direction, dismissal and snooze, so the trail tells the two apart. A record from before
 * this field has none, and reads as the page.
 */
export type KeyUsed = "page" | "view";
export type Answer = {
	choice: number;
	label: string;
	note?: string;
	/** The ruling the answer saved; `proposed` when it was only proposed (the Decisions view's save) and waits for the full page's confirm. */
	ruling?: { id: string; decides: string; scope?: RulingScope; proposed?: true };
	by: "page" | "batch";
	/** The key the answer was made with (a batch is the page's). */
	key?: KeyUsed;
	t: string;
	deliveryId: string;
	kind?: AnswerKind;
};
/** A question put off until a time: the page keeps it off the active list while `active`, and the daemon tells the principal when it returns. */
type Snooze = {
	/** When it returns: an ISO time. */
	until: string;
	/** When it was snoozed. */
	at: string;
	/** The key the snooze was made with; absent on one made before the field, which was the page's. */
	key?: KeyUsed;
	/** `until` has not passed yet: the item is in the Snoozed section, not the active list. */
	active: boolean;
	/** The daemon has handled its return (src/core/items/snooze.ts `returnDueSnoozes`). */
	returned: boolean;
};
export type QuestionState = Question & {
	status: QuestionStatus;
	answer?: Answer;
	/** A dismissed item: "already handled / no longer needed", with the principal's optional note. Never an answer. */
	dismissal?: { note?: string; t: string };
	snooze?: Snooze;
	delivered: boolean;
	notNowAt?: string;
	/** A thread-routed answer's direct send: whether it reached the item's thread. */
	relay?: { outcome: "delivered" | "failed"; t: string; detail?: string };
};

export const QUEUE = "queue";
/** A new question's ID: `Q-` and a short time-ordered, random tail. */
export const newItemId = () => `Q-${Date.now().toString(36).slice(-5)}${randomBytes(2).toString("hex")}`;
export const evidenceRoot = (state: string) => `${state}/evidence`;
/** Question IDs are minted by ask.ts and are the only names the evidence route accepts as a directory. */
export const ITEM_ID = /^Q-[a-z0-9]{4,16}$/;
/** The marker each card carries, so the page can find the card that shows its item. */
export const cardTag = (id: string) => `[${id}]`;
export const tagIn = (text: string): string | undefined => text.match(/\[(Q-[a-z0-9]{4,16})\]/)?.[1];

/**
 * Pure: an item that can never wait. A secret (`secret: true` or the tag "Secret"), an approval (the tag "Approval"), a
 * daemon's card pointer (`cardRequest`: an approval, secret or link card) and an item whose risk declaration crosses the flag
 * rule (./risk.ts `riskFlag`) are ALWAYS urgent: `urgent: false` on one is ignored wherever it comes from (ask.ts says so on
 * stderr), so none is ever posted late or listed under NOT URGENT. The risk flag only ever adds urgency here; nothing lowers it.
 */
export const alwaysUrgent = (q: Pick<Question, "secret" | "tag" | "cardRequest" | "risk">): boolean =>
	q.secret === true ||
	(typeof q.cardRequest === "string" && q.cardRequest !== "") ||
	/^\s*(approval|secret)\s*$/i.test(q.tag ?? "") ||
	riskFlag(q.risk).flagged;
/** Pure: ideas and post-merge reviews default to silent; approvals, secrets, flagged risks and backend card pointers always take precedence. */
export const isUrgent = (q: Pick<Question, "kind" | "urgent" | "secret" | "tag" | "cardRequest" | "risk">): boolean =>
	alwaysUrgent(q) || (isBlockingKind(q.kind) && q.urgent !== false);
/** Every read and write exposes effective urgency, including ideas filed before they defaulted to silent. */
function withUrgency(q: Question): Question {
	if (!isUrgent(q)) return { ...q, urgent: false };
	if (q.urgent !== false || !alwaysUrgent(q)) return q;
	const { urgent: _dropped, ...rest } = q;
	return rest;
}

/**
 * Puts a question on the queue as an item (triggered but silenced: its answer, not its arrival, is what wakes the Steward) and
 * records its evidence rows, in one transaction. Asking the same id twice changes nothing.
 */
export function askQuestion(store: Store, q: Question, now = Date.now()) {
	// An approval or a secret is always urgent: a demotion is dropped here, so no path that files a question can store one.
	const { evidence, details, ...rest } = withUrgency(q);
	store.tx(() => {
		if (store.items.get(QUEUE, q.id)) return;
		ledgerEvents(store).asked(q.id);
		store.items.observe({
			source: QUEUE,
			kind: "question",
			dedupKey: q.id,
			mode: "silenced",
			...(q.threadId ? { subject: { kind: "thread", id: q.threadId } } : {}),
			payload: !q.secret && details !== undefined ? { ...rest, details } : rest,
			now,
		});
		if (evidence?.length)
			store.evidence.put(
				QUEUE,
				q.id,
				evidence.map((e) => ({
					type: e.type,
					...(e.path ? { name: e.path } : {}),
					...(e.url ? { url: e.url } : {}),
					...(e.caption ? { caption: e.caption } : {}),
				})),
			);
	});
}

/** What the principal reads and answers: asking a question again by its id may change none of it. */
const AS_FILED = ["kind", "tag", "title", "context", "details", "options"] as const;

/**
 * Asking an open question again by its id replaces its risk declaration and recommendation (one left off is removed, but a declaration is
 * never dropped) and rewrites nothing else, so changed words or options are refused. Urgency is never lowered. `raised`: the replacement
 * made urgent a question that was not (and is not snoozed), so it is to be posted now.
 */
export function reviseDeclaration(store: Store, q: Question): { item: Question; raised: boolean } | { error: string } {
	return store.tx(() => {
		const cur = getQuestion(store, q.id);
		if (cur?.status !== "open")
			return { error: `ask: no open question ${q.id} to revise; leave "id" out to file a new one` };
		const changed = AS_FILED.filter((k) => !Bun.deepEquals(cur[k], q[k]));
		if (changed.length)
			return {
				error: `ask: asking ${q.id} again changes only "risk" and "recommendation", but its ${changed.join(", ")} differ; leave "id" out to file a new question`,
			};
		if (cur.risk && !q.risk)
			return { error: `ask: ${q.id} has a risk declaration, which is replaced, not dropped; send "risk"` };
		const wasUrgent = cur.urgent !== false;
		store.items.patch(QUEUE, q.id, {
			risk: q.risk,
			recommendation: q.recommendation,
			...(wasUrgent ? { urgent: undefined } : {}),
		});
		const next = getQuestion(store, q.id) as QuestionState;
		return { item: plainQuestion(next), raised: !wasUrgent && isUrgent(next) && !next.snooze?.active };
	});
}

/** Pure: the question as it was filed, without the state read from its claim, relay and snooze. What an adapter posts. */
export function plainQuestion(q: QuestionState): Question {
	const { status: _s, answer: _a, dismissal: _d, snooze: _z, delivered: _v, notNowAt: _n, relay: _r, ...filed } = q;
	return filed;
}

/** The payload fields a snooze keeps (see `snoozeOf`): read into `snooze`, so they are not also left on the question. */
const SNOOZE_FIELDS = ["snoozedUntil", "snoozedAt", "snoozedKey", "snoozeReturned"] as const;
const withoutSnoozeFields = (q: Question): Question => {
	const filed: Record<string, unknown> = { ...q };
	for (const k of SNOOZE_FIELDS) delete filed[k];
	delete filed.closedQuietly;
	return filed as Question;
};

/**
 * Where a question stands, from its payload and its claim's answer: its status, the answer or the dismissal (a dismissal is recorded in the
 * claim but is never an answer, so it is read back as `dismissal`, never as `answer`) and the snooze an open item carries.
 */
function outcomeOf(
	payload: Record<string, unknown>,
	given: Answer | undefined,
	answered: boolean,
	now: number,
): Pick<QuestionState, "status" | "answer" | "dismissal" | "snooze"> {
	const dismissed = given?.kind === "dismissed";
	const closed = quietClose(payload);
	const snooze = answered ? undefined : snoozeOf(payload, now);
	const gone = dismissed ? given : closed && { note: closed.how, t: closed.t };
	return {
		status: statusOf(payload, { dismissed: dismissed || closed !== undefined, answered }),
		...(given && !dismissed ? { answer: given } : {}),
		...(gone ? { dismissal: { ...(gone.note ? { note: gone.note } : {}), t: gone.t } } : {}),
		...(snooze ? { snooze } : {}),
	};
}

/** The snooze an open item carries, read against `now`: a snooze whose time has passed is not active, and the item is on the active list. */
function snoozeOf(payload: Record<string, unknown>, now: number): Snooze | undefined {
	if (typeof payload.snoozedUntil !== "string") return undefined;
	const until = Date.parse(payload.snoozedUntil);
	if (Number.isNaN(until)) return undefined;
	return {
		until: payload.snoozedUntil,
		at: typeof payload.snoozedAt === "string" ? payload.snoozedAt : payload.snoozedUntil,
		...(payload.snoozedKey === "view" || payload.snoozedKey === "page" ? { key: payload.snoozedKey } : {}),
		active: until > now,
		returned: payload.snoozeReturned === payload.snoozedUntil,
	};
}

/** `{}` unless `cond`, so an optional field is left off a state rather than set to undefined. */
const when = <T extends object>(cond: unknown, fields: T): Partial<T> => (cond ? fields : {});

/** Stored evidence rows as the evidence a question shows: the file's name is its path. */
const evidenceOf = (rows: EvidenceRow[]): Evidence[] =>
	rows.map(
		(e): Evidence => ({
			type: e.type,
			...(e.name ? { path: e.name } : {}),
			...(e.url ? { url: e.url } : {}),
			...(e.caption ? { caption: e.caption } : {}),
		}),
	);

/** One question's state, composed from its item, its claim, its direct send and its evidence rows. */
function stateOf(
	i: Item,
	{
		claim,
		ev,
		relay,
	}: { claim: ClaimRecord | undefined; ev: EvidenceRow[] | undefined; relay: RelayRecord | undefined },
	now: number,
): QuestionState {
	// Answered is the claim on its one wake (taken in the same transaction as the answer), or resolved.
	const answered = claim !== undefined || i.status === "resolved";
	const onCard = i.payload.answeredOnCard === true || quietClose(i.payload) !== undefined;
	const setAside = i.payload.notNowAt;
	const outcome = relay?.outcome;
	const sent =
		relay && outcome ? { outcome, t: relay.t ?? "", ...(relay.detail ? { detail: relay.detail } : {}) } : undefined;
	const notNowAt = i.status === "acknowledged" && !answered && typeof setAside === "string" ? setAside : undefined;
	return {
		// A row stored before the always-urgent rule, or written around askQuestion, is read back urgent all the same.
		...withUrgency(withoutSnoozeFields(i.payload as unknown as Question)),
		...when(ev?.length, { evidence: evidenceOf(ev ?? []) }),
		...outcomeOf(i.payload, claim?.answer as Answer | undefined, answered, now),
		delivered: i.status === "resolved" && !onCard,
		...when(notNowAt !== undefined, { notNowAt }),
		...when(sent, { relay: sent }),
	};
}

/**
 * Every question and where it stands, composed from the item, its claim, its direct send and its evidence. `now` is the clock a snooze
 * is read against: nothing rewrites a snoozed item when its time passes, so it is back on the active list the moment `now` reaches it.
 */
export function questionStates(store: Store, now = Date.now()): Map<string, QuestionState> {
	const claims = new Map(store.claims.list(QUEUE).map((c) => [c.item, c]));
	const relays = store.claims.listRelays(QUEUE);
	const evidence = store.evidence.listAll(QUEUE);
	const out = new Map<string, QuestionState>();
	for (const i of store.items.list({ source: QUEUE, kind: "question" }))
		out.set(
			i.dedupKey,
			stateOf(i, { claim: claims.get(i.dedupKey), ev: evidence.get(i.dedupKey), relay: relays.get(i.dedupKey) }, now),
		);
	return out;
}
export const getQuestion = (store: Store, id: string): QuestionState | undefined => questionStates(store).get(id);

/** Sets a question aside: it stays open and answerable, and sinks to the end of the ranking. */
export function notNow(store: Store, id: string, t = new Date().toISOString()) {
	store.items.acknowledge(QUEUE, id, Date.parse(t), { notNowAt: t });
}
