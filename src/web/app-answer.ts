/** Answering one queue item (or a batch of them): the checks, the claim, the ruling it saves and the reply. */

import { crashPoint } from "../core/crash.ts";
import { closedQuietly } from "../core/items/question-close.ts";
import type { Answer, KeyUsed, QuestionState } from "../core/items/questions.ts";
import { type Claim, claimWake, enqueueClaim, pageClaim, wokenBy } from "../core/items/questions-claim.ts";
import { answerDeliveryId } from "../core/items/questions-wake.ts";
import { clearSnooze } from "../core/items/snooze.ts";
import { ledgerEvents } from "../core/obs/ledger.ts";
import { recordInForce, recordProposal, stageRulings } from "../core/ops/rulings.ts";
import { expiresProblem, isExpired } from "../core/ops/rulings-expiry.ts";
import { checkScopeChange, parseScope, type RulingScope, type ScopeAuthority } from "../core/ops/rulings-scope.ts";
import type { Ctx } from "./app-ctx.ts";
import { INLINE_ANSWER_FIELDS } from "./app-http.ts";
import { follow } from "./app-relay.ts";
import { closedReply, heardOn, takenReply, unsettleable } from "./queue-actions.ts";
import { VIEW_KEY_ANSWER_FIELDS } from "./view-key.ts";

export type AnswerIn = {
	choice: number;
	note?: string;
	saveRuling?: boolean;
	rulingWording?: string;
	/** Who the saved ruling reaches (src/core/ops/rulings-scope.ts); absent, the question's `proposedScope`, else the Steward alone. */
	rulingScope?: string;
};
type Reply = { status: number; body: unknown };
const refusal = (status: number, error: string): Reply => ({ status, body: { error } });
/** One step of a check that can stop with a reply of its own. */
type Step<T> = { ok: true; value: T } | { ok: false; reply: Reply };
const pass = <T>(value: T): Step<T> => ({ ok: true, value });
const stop = (status: number, error: string): Step<never> => ({ ok: false, reply: refusal(status, error) });

/**
 * An inline frame answers a question with a choice, a note and the save-as-a-ruling offer; the view key's answer is a choice and the offer,
 * never a note (`choiceOnly`). Any other field is refused, not ignored. A ruling either saves is only proposed (`stagedRuling`).
 */
function inlineRefusal(body: AnswerIn, choiceOnly: boolean): Reply | undefined {
	const allowed = choiceOnly ? VIEW_KEY_ANSWER_FIELDS : INLINE_ANSWER_FIELDS;
	const extra = Object.keys(body).filter((k) => !allowed.has(k));
	if (extra.length)
		return refusal(
			403,
			choiceOnly
				? `the Decisions view may only choose an option and save it as a ruling, not ${extra.map((k) => JSON.stringify(k)).join(", ")}: a note is a direction, or answer on the full page`
				: `an inline frame may only choose an option, add a note and save it as a ruling, not ${extra.map((k) => JSON.stringify(k)).join(", ")}: answer on the full page`,
		);
	if (body.note !== undefined && typeof body.note !== "string") return refusal(400, "note must be text");
	return undefined;
}

/** The item an answer is for, when it can still be answered here. */
function answerableItem(ctx: Ctx, id: string): Step<QuestionState> {
	const i = ctx.state().get(id);
	if (!i) return stop(404, "no such item");
	const refused = unsettleable(i);
	return refused ? { ok: false, reply: refused } : pass(i);
}

/** The label of the option chosen, when the choice is one of the item's options. */
function chosenLabel(i: QuestionState, choice: number): Step<string> {
	const option = Number.isInteger(choice) && choice >= 0 ? i.options[choice] : undefined;
	return option ? pass(option.label) : stop(400, "choose one of the options");
}

/** The ruling an answer saves: what it decides and who it reaches. */
type ToSave = { decides: string; scope: RulingScope; by: ScopeAuthority };

/**
 * The scope a saved ruling takes, checked against who taps (src/core/ops/rulings-scope.ts): the page's key is the principal's own act and may
 * set any; the view key (copied into the thread) may pick any too, because its save is only a proposal that reaches no one until confirmed.
 */
function scopeToSave(i: QuestionState, body: AnswerIn, by: ScopeAuthority): Step<RulingScope> {
	let scope: RulingScope;
	try {
		scope = body.rulingScope === undefined ? (i.proposedScope ?? "steward") : parseScope(body.rulingScope);
	} catch (e) {
		return stop(400, (e as Error).message);
	}
	if (by === "view") return pass(scope);
	try {
		return pass(checkScopeChange("steward", scope, { by }));
	} catch (e) {
		return stop(403, (e as Error).message);
	}
}

/** The ruling this answer saves: none unless "Save as a ruling" was explicitly ticked, on any surface (the page, a batch item, the Decisions view). */
function rulingToSave(ctx: Ctx, i: QuestionState, body: AnswerIn, by: ScopeAuthority): Step<ToSave | undefined> {
	const wantsRuling = body.saveRuling === true;
	const decides = wantsRuling
		? (typeof body.rulingWording === "string" && body.rulingWording.trim()) || i.proposedRuling
		: undefined;
	if (wantsRuling && !decides) return stop(400, "there is no ruling wording to save");
	const expiryProblem = decides && i.proposedExpires ? expiresProblem(i.proposedExpires) : undefined;
	if (expiryProblem)
		return stop(400, `the proposed ruling's expiry ${expiryProblem}: save it without a ruling, or write a new one`);
	if (decides && i.proposedExpires && isExpired({ expires: i.proposedExpires }, ctx.clock()))
		return stop(
			400,
			`the proposed ruling expired on ${i.proposedExpires}: save it without a ruling, or write a new one`,
		);
	if (!decides) return pass(undefined);
	const scope = scopeToSave(i, body, by);
	return scope.ok ? pass({ decides, scope: scope.value, by }) : scope;
}

/**
 * The ruling an answer saves, recorded in the list in memory: an identical live ruling is that ruling, so saving twice adds nothing. The view
 * key (or the page's key from a frame) is copied into the thread, so its save is a proposal at the wording and scope it picked: never in force
 * until the principal confirms it on the full page with the page's own key.
 */
function stagedRuling(
	ctx: Ctx,
	i: QuestionState,
	list: Parameters<typeof recordInForce>[0],
	{ save, how, surface }: { save: ToSave; how: string; surface: string },
) {
	const opts = { ...(i.proposedExpires ? { expires: i.proposedExpires } : {}), scope: save.scope };
	if (save.by === "view")
		return recordProposal(
			list,
			{
				words: how,
				decides: save.decides.trim(),
				item: i.id,
				opts,
				// Which credential saved it, never who tapped: the view key is copied into the thread.
				how: `proposed from ${surface}, answering ${i.id}: not in force until confirmed on the full page`,
			},
			ctx.clock(),
		);
	return recordInForce(
		list,
		{
			words: how,
			decides: save.decides.trim(),
			source: "card",
			how: `saved and confirmed by the principal on ${surface}, answering ${i.id}`,
			item: i.id,
			opts,
			by: save.by,
		},
		ctx.clock(),
	);
}

/** Pure: the words a ruling's history gives the surface it was saved on. */
const surfaceOf = (base: Answer) =>
	base.key === "view"
		? "the Decisions view (shared key)"
		: base.by === "batch"
			? "a batch answer on the queue page"
			: "the queue page";

/** The answer with the ruling it saves staged in memory (nothing written yet): the staged list to commit, the ruling, and the answer citing it. */
function stagedAnswer(ctx: Ctx, i: QuestionState, base: Answer, save: ToSave | undefined) {
	const staged = stageRulings(ctx.d.store);
	if (!save) return { staged, ruling: undefined, answer: base };
	const how = `${base.label}${base.note ? `. ${base.note}` : ""}`;
	const ruling = stagedRuling(ctx, i, staged.list, { save, how, surface: surfaceOf(base) });
	return {
		staged,
		ruling,
		answer: {
			...base,
			ruling: {
				id: ruling.id,
				decides: ruling.decides,
				scope: ruling.scope,
				...(ruling.status === "proposed" ? { proposed: true as const } : {}),
			},
		},
	};
}

/**
 * Every refusal comes before the claim, and a refused answer writes nothing. The claim, the answer, the ruling it saves and
 * the wake's outbox row are ONE transaction: they commit together or not at all, so no crash can leave the answer half made.
 * An item whose one wake is already claimed (by an earlier answer, in this process or another) refuses this one.
 */
function claimAnswer(ctx: Ctx, i: QuestionState, base: Answer, save: ToSave | undefined) {
	const { d } = ctx;
	const made: { claim?: Claim; lost?: Claim; gone?: true } = {};
	d.store.tx(() => {
		if (closedQuietly(d.store, i.id)) {
			made.gone = true;
			return;
		}
		// The ruling is saved only once the claim is won, in this same transaction.
		const { staged, ruling, answer } = stagedAnswer(ctx, i, base, save);
		const c = pageClaim(i, answer, ruling);
		const r = claimWake(d.store, c);
		if (!r.won) {
			made.lost = r.claim;
			return;
		}
		if (ruling) staged.commit();
		// Answering a snoozed item (from another surface, or one that returned meanwhile) ends its snooze.
		if (i.snooze) clearSnooze(d.store, i.id);
		// A thread-routed answer's wake is only its fallback: it is written if the direct send fails (follow).
		if (!c.relay) enqueueClaim(d.store, c, c.message, ctx.clock());
		made.claim = c;
		crashPoint("before-commit");
	});
	return made;
}

/** The reply to an answer that is recorded. The wake is queued for the daemon's relay, which sends it on its next poll. */
function recordedReply(
	ctx: Ctx,
	i: QuestionState,
	claim: Claim,
	{ by, label, said }: { by: "page" | "batch"; label: string; said?: string | undefined },
): Reply {
	crashPoint("committed");
	const a = claim.answer;
	if (!a) throw Error(`the page's claim on ${i.id} carries no answer`);
	ledgerEvents(ctx.d.store).answered(i.id, a);
	ctx.d.log("answered", { id: i.id, choice: a.choice, by, key: a.key, ruling: a.ruling?.id });
	if (claim.relay) ctx.track(follow(ctx, claim));
	// The note is the principal's own words: kept for the ruling auto-offer when it is on, unless the answer already saved a ruling. It is
	// heard as it was written, before the note's own cut, so words over the limit are not heard at all rather than offered with their end cut off.
	if (a.note && !a.ruling && said) ctx.hear({ words: said, from: "answer-note", ...heardOn(i) });
	return {
		status: 200,
		body: {
			ok: true,
			id: i.id,
			choice: label,
			ruling: a.ruling?.id,
			...(a.ruling?.scope ? { scope: a.ruling.scope } : {}),
			...(a.ruling?.proposed ? { proposed: true } : {}),
			to: claim.relay ? "thread" : "steward",
			recorded: true,
			wake: claim.relay ? "thread send started" : "queued",
		},
	};
}

/**
 * Who an answer comes from and how it reached the page: from the page itself or a batch, from an inline frame (or any key that is not the page's
 * own) or the full page, with the key it proved, and whether the answer may carry a choice only (the view key's).
 */
export type Via = { by: "page" | "batch"; inline?: boolean; key?: KeyUsed; choiceOnly?: boolean };

const noteOf = (body: AnswerIn): string | undefined =>
	typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 4000) : undefined;

/** The page's own tap (the full page, a batch) is the principal's act; the view key, or the page key from a frame, only proposes a ruling. */
const authorityOf = (key: KeyUsed | undefined, inline: boolean | undefined): ScopeAuthority =>
	key === "view" || inline ? "view" : "owner";

function answerNow(ctx: Ctx, id: string, body: AnswerIn, { by, inline, key, choiceOnly }: Via): Reply {
	const bad = inline ? inlineRefusal(body, choiceOnly === true) : undefined;
	if (bad) return bad;
	const found = answerableItem(ctx, id);
	if (!found.ok) return found.reply;
	const i = found.value;
	// A batch was decided from a list read before this change got its turn: an item snoozed since is no longer on the active list.
	if (by === "batch" && i.snooze?.active) return refusal(409, "snoozed: it is off the active list");
	const chosen = chosenLabel(i, body.choice);
	if (!chosen.ok) return chosen.reply;
	const note = noteOf(body);
	const wording = rulingToSave(ctx, i, body, authorityOf(key, inline));
	if (!wording.ok) return wording.reply;
	const held = wokenBy(ctx.d.store, i.id);
	if (held !== undefined) return takenReply(held);
	const base: Answer = {
		choice: body.choice,
		label: chosen.value,
		...(note ? { note } : {}),
		by,
		key: key ?? "page",
		t: new Date().toISOString(),
		deliveryId: answerDeliveryId(i.id),
	};
	const made = claimAnswer(ctx, i, base, wording.value);
	if (made.gone) return closedReply;
	if (!made.claim) return takenReply(made.lost?.owner ?? "");
	return recordedReply(ctx, i, made.claim, {
		by,
		label: chosen.value,
		said: typeof body.note === "string" ? body.note : undefined,
	});
}

/** Records the principal's answer once. A second answer to the same item is refused, so it can never send a second wake. */
export function answer(ctx: Ctx, id: string, body: AnswerIn, via: Via): Promise<Reply> {
	return ctx.serial(() => answerNow(ctx, id, body, via));
}
