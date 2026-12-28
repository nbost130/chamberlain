/** The rulings page's API: the list it shows (/api/rulings) and the change each ruling action makes (POST /api/rulings/<id>/<action>). */
import { type Ruling, readRulings } from "../core/ops/rulings.ts";
import {
	type ConfirmRulingOpts,
	confirmRuling,
	editRuling,
	type PreviewCopy,
	retireRuling,
	scopeRuling,
} from "../core/ops/rulings-change.ts";
import { isExpired } from "../core/ops/rulings-expiry.ts";
import { pendingFeedback, requestRulingFeedback } from "../core/ops/rulings-feedback.ts";
import { citations } from "../core/ops/rulings-read.ts";
import { narrowerInForce, supersedeTargets } from "../core/ops/rulings-supersede.ts";
import type { Ctx } from "./app-ctx.ts";
import { fail, json } from "./app-http.ts";
import type { Authority } from "./view-key.ts";

/** The id, scope and time bounds the confirm shows for a copy it may retire or a ruling `supersedes` will retire. */
const shownCopy = (x: Ruling) => ({
	id: x.id,
	scope: x.scope,
	...(x.expires ? { expires: x.expires } : {}),
	...(x.until ? { until: x.until } : {}),
	...(x.untilClosed ? { untilClosed: x.untilClosed } : {}),
});

const redactHistory = (history: Ruling["history"], full: boolean) =>
	full ? history : history?.map(({ feedback: _feedback, ...rest }) => rest);

const shownFeedbackOf = (r: Ruling, full: boolean) => {
	const feedback = pendingFeedback(r);
	if (!feedback) return undefined;
	return full ? feedback : { t: feedback.t };
};

/**
 * The rulings list for `/api/rulings`. Restricted readers (`view` key or frame) see the waiting status on a proposal
 * whose rewording was requested, never the principal's feedback note in `pendingFeedback` or raw `history`.
 */
export function rulingsView(ctx: Ctx, authority: Authority = "full") {
	const list = readRulings(ctx.d.store);
	const cites = citations(ctx.d.store.decisions.list());
	const nowMs = ctx.clock();
	const full = authority === "full";
	return list.map((r) => {
		const pending = r.status === "proposed" || !r.confirmed;
		const history = redactHistory(r.history, full);
		const shownFeedback = shownFeedbackOf(r, full);
		const cited = cites.get(r.id) ?? [];
		return {
			...r,
			...(history !== undefined ? { history } : {}),
			expired: r.status !== "retired" && isExpired(r, nowMs),
			cited: cited.length,
			recent: cited.slice(0, 3),
			...(shownFeedback ? { pendingFeedback: shownFeedback } : {}),
			...(pending ? { narrower: narrowerInForce(list, r, nowMs).map(shownCopy) } : {}),
			...(r.status !== "retired" && r.supersedes?.length
				? { willRetire: supersedeTargets(list, r).map(shownCopy) }
				: {}),
		};
	});
}

const optString = (raw: unknown): string | undefined => (typeof raw === "string" ? raw : undefined);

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

const parseConfirmBody = (body: Record<string, unknown>, scope: string | undefined): ConfirmRulingOpts => ({
	decides: optString(body.decides),
	scope,
	retireNarrower: previewList(body.retireNarrower, "retireNarrower"),
	willRetire: previewList(body.willRetire, "willRetire") ?? [],
	expectedDecides: optString(body.expectedDecides),
	expectedScope: optString(body.expectedScope),
	expectedExpires: optString(body.expectedExpires),
	expectedUntil: optString(body.expectedUntil),
	expectedUntilClosed: optString(body.expectedUntilClosed),
});

const confirmOpts = (b: ConfirmRulingOpts) => ({
	decides: b.decides,
	...(b.scope ? { scope: b.scope } : {}),
	...(b.retireNarrower ? { retireNarrower: b.retireNarrower } : {}),
	...(b.willRetire ? { willRetire: b.willRetire } : {}),
	...(b.expectedDecides !== undefined ? { expectedDecides: b.expectedDecides } : {}),
	...(b.expectedScope !== undefined
		? {
				expectedScope: b.expectedScope,
				expectedExpires: b.expectedExpires,
				expectedUntil: b.expectedUntil,
				expectedUntilClosed: b.expectedUntilClosed,
			}
		: {}),
});

/**
 * The change a ruling action makes. Undefined for an action that is not one. Only the full page reaches these (the view key is refused every
 * ruling route), so a scope set here, on confirm or on its own, is the principal's own act (src/core/ops/rulings-scope.ts).
 */
function changeRuling(ctx: Ctx, id: string, action: string, b: ConfirmRulingOpts) {
	const { store } = ctx.d;
	if (action === "confirm") return confirmRuling(store, id, confirmOpts(b), ctx.clock);
	if (action === "scope") return scopeRuling(store, id, { scope: b.scope ?? "", by: "owner" }, ctx.clock);
	if (action === "edit") return editRuling(store, id, b.decides ?? "", ctx.clock);
	if (action === "once") return retireRuling(store, id, { how: "only this once" }, ctx.clock);
	if (action === "retire") return retireRuling(store, id, { how: "retired" }, ctx.clock);
	return undefined;
}

function feedbackRoute(
	ctx: Ctx,
	id: string,
	{ body, sameOrigin }: { body: Record<string, unknown>; sameOrigin: boolean },
): Response {
	if (!sameOrigin) return fail(403, "refused: feedback requires a same-origin request");
	if (typeof body.note !== "string") return fail(400, "feedback note must be text");
	try {
		const { ruling, deliveryId } = requestRulingFeedback(
			ctx.d.store,
			id,
			{ note: body.note, draft: optString(body.decides) },
			ctx.clock,
		);
		ctx.d.log("ruling-changed", { id, action: "feedback", key: "page" });
		return json({ ok: true, ruling, deliveryId, wake: "queued" });
	} catch (e) {
		const message = String((e as Error).message);
		const status = message.includes("already in force") || message.includes("is retired") ? 409 : 400;
		return fail(status, message);
	}
}

export function rulingRoute(
	ctx: Ctx,
	id: string,
	action: string,
	{ body, sameOrigin }: { body: Record<string, unknown>; sameOrigin: boolean },
): Response {
	if (action === "feedback") return feedbackRoute(ctx, id, { body, sameOrigin });
	// A scope that is sent must be one: an empty or non-text scope never falls back to the one stored (a proposal's guess may be everywhere).
	if (body.scope !== undefined && (typeof body.scope !== "string" || !body.scope.trim()))
		return fail(400, "scope must be steward, everywhere or repo:<owner>/<name>");
	try {
		const r = changeRuling(ctx, id, action, parseConfirmBody(body, optString(body.scope)));
		if (!r) return fail(404, "unknown action");
		// Only the full page gets here (apiPost), so the key is the page's own.
		ctx.d.log("ruling-changed", { id, action, key: "page" });
		return json({ ok: true, ruling: r });
	} catch (e) {
		const message = String((e as Error).message);
		return fail(message.includes("changed since the page was shown") ? 409 : 400, message);
	}
}
