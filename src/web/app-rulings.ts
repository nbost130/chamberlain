/** The rulings page's API: the list it shows (/api/rulings) and the change each ruling action makes (POST /api/rulings/<id>/<action>). */
import { type Ruling, readRulings } from "../core/ops/rulings.ts";
import { confirmRuling, editRuling, retireRuling, scopeRuling } from "../core/ops/rulings-change.ts";
import { isExpired } from "../core/ops/rulings-expiry.ts";
import { pendingFeedback, requestRulingFeedback } from "../core/ops/rulings-feedback.ts";
import { citations } from "../core/ops/rulings-read.ts";
import { narrowerInForce, supersedeTargets } from "../core/ops/rulings-supersede.ts";
import type { Ctx } from "./app-ctx.ts";
import { fail, json } from "./app-http.ts";

/** The id, scope and time bounds the confirm shows for a copy it may retire or a ruling `supersedes` will retire. */
const shownCopy = (x: Ruling) => ({
	id: x.id,
	scope: x.scope,
	...(x.expires ? { expires: x.expires } : {}),
	...(x.until ? { until: x.until } : {}),
	...(x.untilClosed ? { untilClosed: x.untilClosed } : {}),
});

export function rulingsView(ctx: Ctx) {
	const list = readRulings(ctx.d.store);
	const cites = citations(ctx.d.store.decisions.list());
	const nowMs = ctx.clock();
	return list.map((r) => {
		const pending = r.status === "proposed" || !r.confirmed;
		const feedback = pendingFeedback(r);
		return {
			...r,
			expired: r.status === "in-force" && isExpired(r, nowMs),
			cited: cites.get(r.id)?.length ?? 0,
			recent: (cites.get(r.id) ?? []).slice(0, 3),
			...(feedback ? { pendingFeedback: feedback } : {}),
			...(pending ? { narrower: narrowerInForce(list, r, nowMs).map(shownCopy) } : {}),
			...(r.status !== "retired" && r.supersedes?.length
				? { willRetire: supersedeTargets(list, r).map(shownCopy) }
				: {}),
		};
	});
}

type PreviewCopy = { id: string; scope?: string; expires?: string; until?: string; untilClosed?: string };
type ConfirmBody = {
	decides?: string;
	scope?: string;
	retireNarrower?: PreviewCopy[];
	willRetire?: PreviewCopy[];
	expectedScope?: string;
	expectedExpires?: string;
	expectedUntil?: string;
	expectedUntilClosed?: string;
};

const previewList = (raw: unknown, name: string): PreviewCopy[] | undefined => {
	if (raw === undefined) return undefined;
	if (!Array.isArray(raw)) throw Error(`${name} must be a list of previewed rulings`);
	return raw.map((x) => {
		if (!x || typeof x !== "object" || typeof (x as PreviewCopy).id !== "string" || !(x as PreviewCopy).id.trim())
			throw Error(`${name} must be a list of previewed rulings`);
		const c = x as PreviewCopy;
		return {
			id: c.id,
			...(typeof c.scope === "string" ? { scope: c.scope } : {}),
			...(typeof c.expires === "string" ? { expires: c.expires } : {}),
			...(typeof c.until === "string" ? { until: c.until } : {}),
			...(typeof c.untilClosed === "string" ? { untilClosed: c.untilClosed } : {}),
		};
	});
};

/**
 * The change a ruling action makes. Undefined for an action that is not one. Only the full page reaches these (the view key is refused every
 * ruling route), so a scope set here, on confirm or on its own, is the principal's own act (src/core/ops/rulings-scope.ts).
 */
function changeRuling(
	ctx: Ctx,
	id: string,
	action: string,
	{
		decides,
		scope,
		retireNarrower,
		willRetire,
		expectedScope,
		expectedExpires,
		expectedUntil,
		expectedUntilClosed,
	}: ConfirmBody,
) {
	const { store } = ctx.d;
	if (action === "confirm")
		return confirmRuling(
			store,
			id,
			{
				decides,
				...(scope ? { scope } : {}),
				...(retireNarrower ? { retireNarrower } : {}),
				...(willRetire ? { willRetire } : {}),
				...(expectedScope !== undefined ? { expectedScope, expectedExpires, expectedUntil, expectedUntilClosed } : {}),
			},
			ctx.clock,
		);
	if (action === "scope") return scopeRuling(store, id, { scope: scope ?? "", by: "owner" }, ctx.clock);
	if (action === "edit") return editRuling(store, id, decides ?? "", ctx.clock);
	if (action === "once") return retireRuling(store, id, { how: "only this once" }, ctx.clock);
	if (action === "retire") return retireRuling(store, id, { how: "retired" }, ctx.clock);
	return undefined;
}

function feedbackRoute(ctx: Ctx, id: string, body: Record<string, unknown>): Response {
	if (typeof body.note !== "string") return fail(400, "feedback note must be text");
	const draft = typeof body.decides === "string" ? body.decides : undefined;
	try {
		const { ruling, deliveryId } = requestRulingFeedback(ctx.d.store, id, { note: body.note, draft }, ctx.clock);
		ctx.d.log("ruling-changed", { id, action: "feedback", key: "page" });
		return json({ ok: true, ruling, deliveryId, wake: "queued" });
	} catch (e) {
		const message = String((e as Error).message);
		const status = message.includes("already in force") || message.includes("is retired") ? 409 : 400;
		return fail(status, message);
	}
}

export function rulingRoute(ctx: Ctx, id: string, action: string, body: Record<string, unknown>): Response {
	if (action === "feedback") return feedbackRoute(ctx, id, body);
	const decides = typeof body.decides === "string" ? body.decides : undefined;
	// A scope that is sent must be one: an empty or non-text scope never falls back to the one stored (a proposal's guess may be everywhere).
	if (body.scope !== undefined && (typeof body.scope !== "string" || !body.scope.trim()))
		return fail(400, "scope must be steward, everywhere or repo:<owner>/<name>");
	const scope = typeof body.scope === "string" ? body.scope : undefined;
	try {
		const retireNarrower = previewList(body.retireNarrower, "retireNarrower");
		const willRetire = previewList(body.willRetire, "willRetire") ?? [];
		const expectedScope = typeof body.expectedScope === "string" ? body.expectedScope : undefined;
		const expectedExpires = typeof body.expectedExpires === "string" ? body.expectedExpires : undefined;
		const expectedUntil = typeof body.expectedUntil === "string" ? body.expectedUntil : undefined;
		const expectedUntilClosed = typeof body.expectedUntilClosed === "string" ? body.expectedUntilClosed : undefined;
		const r = changeRuling(ctx, id, action, {
			decides,
			scope,
			retireNarrower,
			willRetire,
			expectedScope,
			expectedExpires,
			expectedUntil,
			expectedUntilClosed,
		});
		if (!r) return fail(404, "unknown action");
		// Only the full page gets here (apiPost), so the key is the page's own.
		ctx.d.log("ruling-changed", { id, action, key: "page" });
		return json({ ok: true, ruling: r });
	} catch (e) {
		const message = String((e as Error).message);
		return fail(message.includes("changed since the page was shown") ? 409 : 400, message);
	}
}
