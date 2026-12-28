/** Changes to a ruling already filed: confirm it, edit what it decides, retire it. */

import type { Store } from "../store/store.ts";
import { type Clock, type RetiredHow, type Ruling, rescope, updateRulings } from "./rulings.ts";
import { isExpired, iso } from "./rulings-expiry.ts";
import { parseScope, type ScopeAuthority, strictlyCovers } from "./rulings-scope.ts";
import { applySupersedes, logChange, sameText, supersedeCycle, supersedeTargets } from "./rulings-supersede.ts";

function change(
	store: Store,
	id: string,
	fn: (r: Ruling) => void,
	after?: (list: Ruling[], r: Ruling) => void,
): Ruling {
	return updateRulings(store, (list) => {
		const r = list.find((x) => x.id === id);
		if (!r) throw Error(`no ruling ${id}`);
		fn(r);
		after?.(list, r);
		return r;
	});
}

/** What the confirm preview showed for one ruling: its id, scope and time bounds. */
export type PreviewCopy = {
	id: string;
	scope?: string;
	expires?: string;
	until?: string;
	untilClosed?: string;
};

const bound = (
	x: { expires?: string; until?: string; untilClosed?: string },
	key: "expires" | "until" | "untilClosed",
) => x[key] ?? "";

/** True when `current` still has the scope and time bounds the page previewed. */
function samePreview(shown: PreviewCopy, current: Ruling): boolean {
	return (
		(shown.scope ?? "steward").toLowerCase() === (current.scope ?? "steward").toLowerCase() &&
		bound(shown, "expires") === bound(current, "expires") &&
		bound(shown, "until") === bound(current, "until") &&
		bound(shown, "untilClosed") === bound(current, "untilClosed")
	);
}

/** True when `old` is still a live in-force narrower copy of `r`; false when it is already retired. Throws otherwise. */
function isNamedNarrower(old: Ruling | undefined, r: Ruling, id: string, nowMs: number): boolean {
	if (!old) throw Error(`retire ${id}: no such ruling`);
	if (old.status === "retired") return false;
	if (old.status !== "in-force" || isExpired(old, nowMs)) throw Error(`${id} is not in force`);
	if (old.id === r.id || !sameText(old.words, r.words) || !sameText(old.decides, r.decides))
		throw Error(`${id} is not a narrower copy of ${r.id}`);
	if (!strictlyCovers(r.scope ?? "steward", old.scope ?? "steward"))
		throw Error(`${id} is not a narrower copy of ${r.id}`);
	return true;
}

/**
 * In place: retire only the copies the confirm named. Never looks up other narrower copies, so an unseen ruling is left alone.
 * A named copy whose scope or bounds changed, or that is no longer a live narrower copy of `r`, refuses the whole write.
 */
function retireNamedNarrower(list: Ruling[], r: Ruling, copies: PreviewCopy[], nowMs: number) {
	const t = iso(nowMs);
	for (const shown of copies) {
		const old = list.find((x) => x.id === shown.id);
		if (!old) throw Error(`retire ${shown.id}: no such ruling`);
		if (!samePreview(shown, old)) throw Error(`${shown.id} changed since the page was shown`);
		if (!isNamedNarrower(old, r, shown.id, nowMs)) continue;
		logChange(old, { t, what: `retired on the page: narrower copy of ${r.id}` });
		old.status = "retired";
		old.retiredAt = t;
		old.retiredHow = "retired";
		old.retiredWhy = `narrower copy of ${r.id}`;
	}
}

/** Throws when the live proposal no longer has the wording, scope or time bounds the page displayed. */
function checkExpectedPreview(
	r: Ruling,
	opts: {
		expectedDecides?: string;
		expectedScope?: string;
		expectedExpires?: string;
		expectedUntil?: string;
		expectedUntilClosed?: string;
	},
) {
	if (opts.expectedDecides !== undefined && r.decides !== opts.expectedDecides)
		throw Error(`${r.id} changed since the page was shown`);
	if (opts.expectedScope === undefined) return;
	const same =
		(r.scope ?? "steward").toLowerCase() === opts.expectedScope.toLowerCase() &&
		(r.expires ?? "") === (opts.expectedExpires ?? "") &&
		(r.until ?? "") === (opts.expectedUntil ?? "") &&
		(r.untilClosed ?? "") === (opts.expectedUntilClosed ?? "");
	if (!same) throw Error(`${r.id} changed since the page was shown`);
}

/** Throws when the page's preview of what `supersedes` will retire is not the current live set, including scope and bounds. */
function checkPreviewedSupersedes(list: Ruling[], r: Ruling, previewed: PreviewCopy[] | undefined) {
	if (previewed === undefined) return;
	const current = supersedeTargets(list, r);
	const shown = new Map(previewed.map((x) => [x.id, x]));
	if (
		current.length !== shown.size ||
		current.some((x) => {
			const preview = shown.get(x.id);
			return !preview || !samePreview(preview, x);
		})
	)
		throw Error(`confirming ${r.id}: supersedes changed since the page was shown`);
}

/** What a confirm from the rulings page carries: optional wording/scope edits and the previewed ruling fields it expects. */
export type ConfirmRulingOpts = {
	decides?: string;
	scope?: string;
	retireNarrower?: PreviewCopy[];
	willRetire?: PreviewCopy[];
	expectedDecides?: string;
	expectedScope?: string;
	expectedExpires?: string;
	expectedUntil?: string;
	expectedUntilClosed?: string;
};

/**
 * Confirm from the rulings page: in force, confirmed, optionally with new wording for what it decides and a scope (the page's tap is the
 * principal's own act, so it may set any scope). An expired ruling can't be confirmed. `retireNarrower` retires only those named ids, and
 * only when each is still a live narrower copy of this ruling (#185).
 */
export const confirmRuling = (store: Store, id: string, edit?: string | ConfirmRulingOpts, clock: Clock = Date.now) => {
	const opts: ConfirmRulingOpts = typeof edit === "object" ? edit : { decides: edit };
	return change(
		store,
		id,
		(r) => {
			const { decides, scope } = opts;
			const nowMs = clock();
			if (r.status === "retired") throw Error(`${id} is retired`);
			checkExpectedPreview(r, opts);
			if (isExpired(r, nowMs)) throw Error(`${id} expired on ${r.expires}`);
			if (scope !== undefined) rescope(r, parseScope(scope), { by: "owner" }, nowMs);
			const t = iso(nowMs);
			if (decides?.trim() && decides.trim() !== r.decides) {
				logChange(r, { t, what: "wording edited on the page", from: r.decides });
				r.decides = decides.trim();
			}
			logChange(r, {
				t,
				what: r.status === "proposed" ? "confirmed on the page (was a proposal)" : "confirmed on the page",
			});
			r.status = "in-force";
			r.confirmed = true;
			r.confirmedAt = t;
		},
		(list, r) => {
			const c = supersedeCycle(list);
			if (c) throw Error(`confirming ${id} would put a supersede cycle in force: ${c.join(" → ")}`);
			checkPreviewedSupersedes(list, r, opts.willRetire);
			applySupersedes(list, r, clock());
			if (opts.retireNarrower?.length) retireNamedNarrower(list, r, opts.retireNarrower, clock());
		},
	);
};

/**
 * A new scope for a ruling, live or proposed (a retired one keeps the scope it left force with). Narrowing is always allowed; widening is
 * held to who asks (rulings-scope.ts): the page is the principal's act, `quoted` their words from chat, and the Steward alone may not widen.
 */
export const scopeRuling = (
	store: Store,
	id: string,
	{ scope, ...who }: { scope: string; by: ScopeAuthority; quoted?: string },
	clock: Clock = Date.now,
) =>
	change(store, id, (r) => {
		if (r.status === "retired") throw Error(`${id} is retired`);
		if (isExpired(r, clock())) throw Error(`${id} has expired`);
		rescope(r, parseScope(scope), who, clock());
	});

/** New wording only. It changes nothing about whether the ruling is in force or confirmed. */
export const editRuling = (store: Store, id: string, decides: string, clock: Clock = Date.now) =>
	change(store, id, (r) => {
		if (!decides.trim()) throw Error("empty wording");
		logChange(r, { t: iso(clock()), what: "wording edited on the page", from: r.decides });
		r.decides = decides.trim();
	});

/** Refuses a retirement that lacks what its reason needs. Returns the trimmed reason, if one was given. */
function checkRetirement(id: string, how: RetiredHow, why: string | undefined, by: string | undefined) {
	const reason = why?.trim();
	if (how !== "retired" && how !== "only this once" && !reason) throw Error(`retiring ${id} as ${how} needs a reason`);
	if (how === "duplicate" && !by) throw Error(`retiring ${id} as ${how} needs the ruling that replaces it`);
	return reason;
}

/** The history line for a retirement. A housekeeping reason always has `reason` by now: checkRetirement refused it otherwise. */
function retirementNote(how: RetiredHow, by: string | undefined, reason: string | undefined) {
	if (how === "only this once") return "only this once: settled its case, stands for nothing more";
	if (how === "retired") return "retired on the page";
	return `${how}${by ? ` (${by})` : ""}: ${reason ?? ""}`;
}

/**
 * Takes a ruling out of force. The page uses "retired" and "only this once". The housekeeping reasons ("superseded",
 * "duplicate", "expired", "until-closed") need `why`; a duplicate also names the ruling `by` it duplicates, and `by` must be
 * another ruling that is still live. The record is never deleted.
 */
export const retireRuling = (
	store: Store,
	id: string,
	{ how, why, by }: { how: RetiredHow; why?: string; by?: string },
	clock: Clock = Date.now,
) =>
	change(
		store,
		id,
		(r) => {
			if (r.status === "retired") return;
			const reason = checkRetirement(id, how, why, by);
			const t = iso(clock());
			logChange(r, { t, what: retirementNote(how, by, reason) });
			r.status = "retired";
			r.retiredAt = t;
			r.retiredHow = how;
			if (reason) r.retiredWhy = reason;
			if (by) r.supersededBy = by;
		},
		(list, r) => {
			if (
				r.supersededBy &&
				(r.supersededBy === r.id || !list.some((x) => x.id === r.supersededBy && x.status !== "retired"))
			)
				throw Error(`retiring ${r.id}: ${r.supersededBy} is not another ruling that is still live`);
		},
	);
