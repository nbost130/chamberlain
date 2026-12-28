/**
 * Feedback and rewording on a proposed ruling: the principal asks the Steward to reword a proposal from the rulings page
 * (recorded in the ruling's history and queued as one Steward wake in the same transaction), and the Steward updates that
 * proposal's wording in place without ever touching a ruling already in force.
 */

import { rulingFeedbackWakeText } from "../messages.ts";
import { exceedsEncodedCap, TRANSFER_DIGEST_MAX_BYTES } from "../steward/steward-types.ts";
import type { Store } from "../store/store.ts";
import { type Clock, type Ruling, type RulingChange, stageRulings, updateRulings } from "./rulings.ts";
import { isExpired, iso } from "./rulings-expiry.ts";
import { logChange } from "./rulings-supersede.ts";

/** The longest feedback note or draft excerpt a rewording request carries, matching queue notes. */
const FEEDBACK_MAX = 4000;
const CONTEXT_CLIP = 1200;
const REWORD_REQUESTED = "rewording requested on the page";
const REWORDED_BY_STEWARD = "reworded by the Steward";

/** Throws when `r` is not a live proposed ruling that can receive feedback or be reworded by the Steward. */
function checkProposed(r: Ruling | undefined, id: string, nowMs: number, verb: string): Ruling {
	if (!r) throw Error(`no ruling ${id}`);
	if (r.status === "retired") throw Error(`${id} is retired`);
	if (r.status !== "proposed") throw Error(`${id} is already in force; only a proposed ruling can be ${verb}`);
	if (isExpired(r, nowMs)) throw Error(`${id} expired on ${r.expires}`);
	return r;
}

const timeBounds = (r: Ruling) =>
	[
		r.expires ? `expires ${r.expires}` : "",
		r.until ? `until ${r.until}` : "",
		r.untilClosed ? `until ${r.untilClosed} closes` : "",
	]
		.filter(Boolean)
		.join(", ");

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

type WakeParts = { r: Ruling; note: string; seq: number; draft?: string; clipContext?: boolean };

function buildFeedbackWake({ r, note, seq, draft, clipContext }: WakeParts): string {
	const bounds = timeBounds(r);
	const draftTrim = draft?.trim();
	const words = clipContext ? clip(r.words, CONTEXT_CLIP) : r.words;
	const decides = clipContext ? clip(r.decides, CONTEXT_CLIP) : r.decides;
	const lines = [
		`ruling: ${r.id} (proposed, not in force)`,
		`feedback id: ${seq}`,
		`scope: ${r.scope ?? "steward"}`,
		...(bounds ? [`time-bound: ${bounds}`] : []),
		...(r.supersedes?.length ? [`supersedes: ${r.supersedes.join(", ")}`] : []),
		`their words: ${words}`,
		`current proposed wording: ${decides}`,
		...(draftTrim && draftTrim !== r.decides ? [`draft wording in box: ${clip(draftTrim, FEEDBACK_MAX)}`] : []),
		`feedback: ${note}`,
	];
	return rulingFeedbackWakeText(r.id, lines.join("\n"), seq);
}

/**
 * Pure: a feedback wake guaranteed to fit within the relay's encoded replay cap. Drops the optional draft excerpt first,
 * then clips the ruling context lines; throws if the feedback note itself still cannot fit.
 */
function boundedFeedbackWake(
	r: Ruling,
	deliveryId: string,
	{ note, seq, draft }: { note: string; seq: number; draft?: string },
): string {
	const attempts: WakeParts[] = [
		{ r, note, seq, draft },
		...(draft?.trim() ? [{ r, note, seq }] : []),
		{ r, note, seq, clipContext: true },
	];
	for (const a of attempts) {
		const msg = buildFeedbackWake(a);
		if (!exceedsEncodedCap(msg, deliveryId, TRANSFER_DIGEST_MAX_BYTES)) return msg;
	}
	throw Error("feedback is too long to deliver in one wake: shorten the note");
}

/**
 * Records the principal's rewording feedback on a proposed ruling and holds its Steward wake in one transaction.
 * Refuses rulings that are already in force, retired or expired, blank feedback, and messages that exceed the relay cap.
 */
export function requestRulingFeedback(
	store: Store,
	id: string,
	{ note, draft }: { note: string; draft?: string },
	clock: Clock = Date.now,
): { ruling: Ruling; deliveryId: string; seq: number } {
	const cleaned = note.trim().slice(0, FEEDBACK_MAX);
	if (!cleaned) throw Error("write what should change before sending feedback");
	return store.tx(() => {
		const staged = stageRulings(store);
		const nowMs = clock();
		const r = checkProposed(
			staged.list.find((x) => x.id === id),
			id,
			nowMs,
			"sent back for rewording",
		);
		const seq = store.sequence.next();
		const deliveryId = `ruling:feedback:${r.id}:${seq}`;
		const message = boundedFeedbackWake(r, deliveryId, { note: cleaned, seq, draft });
		logChange(r, { t: iso(nowMs), what: REWORD_REQUESTED, feedback: cleaned, seq });
		staged.commit();
		store.wakes.hold({ deliveryId, message, queuedAt: nowMs, kind: "ruling_feedback" });
		return { ruling: r, deliveryId, seq };
	});
}

/**
 * Updates a proposed ruling's wording in place, keeping its id, scope, time bounds and supersedes intact.
 * Refuses rulings that are in force, retired or expired: the Steward may never alter a ruling already in force.
 * When `forFeedback` names the feedback sequence number being answered, any newer feedback stays pending.
 */
export function rewordProposal(
	store: Store,
	id: string,
	decides: string,
	{ forFeedback, clock = Date.now }: { forFeedback?: number; clock?: Clock } = {},
): { ruling: Ruling; changed: boolean } {
	const next = decides.trim();
	if (!next) throw Error("empty wording");
	return updateRulings(store, (list) => {
		const nowMs = clock();
		const r = checkProposed(
			list.find((x) => x.id === id),
			id,
			nowMs,
			"reworded here",
		);
		if (next === r.decides && forFeedback === undefined) return { ruling: r, changed: false };
		const changed = next !== r.decides;
		logChange(r, {
			t: iso(nowMs),
			what: REWORDED_BY_STEWARD,
			from: r.decides,
			...(forFeedback !== undefined ? { forFeedback } : {}),
		});
		if (changed) r.decides = next;
		return { ruling: r, changed };
	});
}

const isManualWordingEdit = (h: RulingChange) => h.from !== undefined && h.what === "wording edited on the page";
const isStewardReword = (h: RulingChange) => h.from !== undefined && h.what === REWORDED_BY_STEWARD;
const isFeedbackEntry = (h: RulingChange): h is RulingChange & { feedback: string } =>
	typeof h.feedback === "string" && h.feedback.trim().length > 0;
const isAnswered = (h: RulingChange, answeredUpTo: number) =>
	h.seq === undefined ? answeredUpTo > 0 : answeredUpTo >= h.seq;

const toPending = (h: RulingChange & { feedback: string }) => ({
	t: h.t,
	note: h.feedback,
	...(h.seq !== undefined ? { seq: h.seq } : {}),
});

/**
 * Pure: the latest unanswered rewording feedback on a proposed ruling, or undefined once it has been answered,
 * edited on the page, confirmed or retired. A Steward rewrite tagged with `forFeedback` only answers feedback up
 * to that sequence number, leaving any newer feedback request waiting.
 */
export function pendingFeedback(r: Ruling): { t: string; note: string; seq?: number } | undefined {
	if (r.status !== "proposed") return undefined;
	let answeredUpTo = 0;
	for (const h of [...(r.history ?? [])].reverse()) {
		if (isManualWordingEdit(h) || (isStewardReword(h) && h.forFeedback === undefined)) return undefined;
		if (isStewardReword(h)) answeredUpTo = Math.max(answeredUpTo, h.forFeedback ?? 0);
		else if (isFeedbackEntry(h)) return isAnswered(h, answeredUpTo) ? undefined : toPending(h);
	}
	return undefined;
}
