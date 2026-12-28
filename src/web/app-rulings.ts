/** The rulings page's API: the list it shows (/api/rulings) and the change each ruling action makes (POST /api/rulings/<id>/<action>). */
import { type Ruling, readRulings } from "../core/ops/rulings.ts";
import { confirmRuling, editRuling, retireRuling, scopeRuling } from "../core/ops/rulings-change.ts";
import { isExpired } from "../core/ops/rulings-expiry.ts";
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
		return {
			...r,
			expired: r.status === "in-force" && isExpired(r, nowMs),
			cited: cites.get(r.id)?.length ?? 0,
			recent: (cites.get(r.id) ?? []).slice(0, 3),
			...(pending ? { narrower: narrowerInForce(list, r, nowMs).map(shownCopy) } : {}),
			...(r.status !== "retired" && r.supersedes?.length
				? { willRetire: supersedeTargets(list, r).map(shownCopy) }
				: {}),
		};
	});
}

type ConfirmBody = { decides?: string; scope?: string; retireNarrower?: string[]; willRetire?: string[] };

/**
 * The change a ruling action makes. Undefined for an action that is not one. Only the full page reaches these (the view key is refused every
 * ruling route), so a scope set here, on confirm or on its own, is the principal's own act (src/core/ops/rulings-scope.ts).
 */
function changeRuling(
	ctx: Ctx,
	id: string,
	action: string,
	{ decides, scope, retireNarrower, willRetire }: ConfirmBody,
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
			},
			ctx.clock,
		);
	if (action === "scope") return scopeRuling(store, id, { scope: scope ?? "", by: "owner" }, ctx.clock);
	if (action === "edit") return editRuling(store, id, decides ?? "", ctx.clock);
	if (action === "once") return retireRuling(store, id, { how: "only this once" }, ctx.clock);
	if (action === "retire") return retireRuling(store, id, { how: "retired" }, ctx.clock);
	return undefined;
}

export function rulingRoute(ctx: Ctx, id: string, action: string, body: Record<string, unknown>): Response {
	const decides = typeof body.decides === "string" ? body.decides : undefined;
	// A scope that is sent must be one: an empty or non-text scope never falls back to the one stored (a proposal's guess may be everywhere).
	if (body.scope !== undefined && (typeof body.scope !== "string" || !body.scope.trim()))
		return fail(400, "scope must be steward, everywhere or repo:<owner>/<name>");
	if (
		body.retireNarrower !== undefined &&
		(!Array.isArray(body.retireNarrower) || body.retireNarrower.some((x) => typeof x !== "string" || !x.trim()))
	)
		return fail(400, "retireNarrower must be a list of ruling ids");
	if (
		body.willRetire !== undefined &&
		(!Array.isArray(body.willRetire) || body.willRetire.some((x) => typeof x !== "string" || !x.trim()))
	)
		return fail(400, "willRetire must be a list of ruling ids");
	const scope = typeof body.scope === "string" ? body.scope : undefined;
	const retireNarrower = Array.isArray(body.retireNarrower) ? (body.retireNarrower as string[]) : undefined;
	const willRetire = Array.isArray(body.willRetire) ? (body.willRetire as string[]) : [];
	try {
		const r = changeRuling(ctx, id, action, { decides, scope, retireNarrower, willRetire });
		if (!r) return fail(404, "unknown action");
		// Only the full page gets here (apiPost), so the key is the page's own.
		ctx.d.log("ruling-changed", { id, action, key: "page" });
		return json({ ok: true, ruling: r });
	} catch (e) {
		return fail(400, String((e as Error).message));
	}
}
