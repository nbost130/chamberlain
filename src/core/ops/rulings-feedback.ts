/**
 * Feedback and rewording on a proposed ruling: the principal asks the Steward to reword a proposal from the rulings page
 * (recorded in the ruling's history and queued as one Steward wake in the same transaction), and the Steward updates that
 * proposal's wording in place without ever touching a ruling already in force.
 */

import { rulingFeedbackWakeText } from "../messages.ts";
import type { Store } from "../store/store.ts";
import { type Clock, type Ruling, stageRulings, updateRulings } from "./rulings.ts";
import { isExpired, iso } from "./rulings-expiry.ts";
import { logChange } from "./rulings-supersede.ts";

/** The longest feedback note a rewording request carries, matching queue notes. */
const FEEDBACK_MAX = 4000;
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

/** Pure: the wake text carrying the principal's rewording feedback on a proposed ruling to the Steward. */
function rulingFeedbackWake(r: Ruling, note: string, draft?: string): string {
	const bounds = timeBounds(r);
	const draftTrim = draft?.trim();
	const lines = [
		`ruling: ${r.id} (proposed, not in force)`,
		`scope: ${r.scope ?? "steward"}`,
		...(bounds ? [`time-bound: ${bounds}`] : []),
		...(r.supersedes?.length ? [`supersedes: ${r.supersedes.join(", ")}`] : []),
		`their words: ${r.words}`,
		`current proposed wording: ${r.decides}`,
		...(draftTrim && draftTrim !== r.decides ? [`draft wording in box: ${draftTrim}`] : []),
		`feedback: ${note}`,
	];
	return rulingFeedbackWakeText(r.id, lines.join("\n"));
}

/**
 * Records the principal's rewording feedback on a proposed ruling and holds its Steward wake in one transaction.
 * Refuses rulings that are already in force, retired or expired, and blank feedback.
 */
export function requestRulingFeedback(
	store: Store,
	id: string,
	{ note, draft }: { note: string; draft?: string },
	clock: Clock = Date.now,
): { ruling: Ruling; deliveryId: string } {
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
		logChange(r, { t: iso(nowMs), what: REWORD_REQUESTED, feedback: cleaned });
		staged.commit();
		store.wakes.hold({
			deliveryId,
			message: rulingFeedbackWake(r, cleaned, draft),
			queuedAt: nowMs,
			kind: "ruling_feedback",
		});
		return { ruling: r, deliveryId };
	});
}

/**
 * Updates a proposed ruling's wording in place, keeping its id, scope, time bounds and supersedes intact.
 * Refuses rulings that are in force, retired or expired: the Steward may never alter a ruling already in force.
 */
export function rewordProposal(
	store: Store,
	id: string,
	decides: string,
	clock: Clock = Date.now,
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
		if (next === r.decides) return { ruling: r, changed: false };
		logChange(r, { t: iso(nowMs), what: REWORDED_BY_STEWARD, from: r.decides });
		r.decides = next;
		return { ruling: r, changed: true };
	});
}

/**
 * Pure: the latest unanswered rewording feedback on a proposed ruling, or undefined once the ruling has been reworded,
 * edited, confirmed or retired.
 */
export function pendingFeedback(r: Ruling): { t: string; note: string } | undefined {
	if (r.status !== "proposed") return undefined;
	const history = r.history ?? [];
	for (let i = history.length - 1; i >= 0; i--) {
		const h = history[i];
		if (!h) continue;
		if (h.from !== undefined && (h.what === REWORDED_BY_STEWARD || h.what === "wording edited on the page"))
			return undefined;
		if (typeof h.feedback === "string" && h.feedback.trim()) return { t: h.t, note: h.feedback };
	}
	return undefined;
}
