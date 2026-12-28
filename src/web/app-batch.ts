/** A batch answer: every listed item with its recommendation, and the save-as-a-ruling offer each item may carry (#178). */
import type { QuestionState } from "../core/items/questions.ts";
import { batchable } from "../core/items/questions-wake.ts";
import { riskFlag } from "../risk/index.ts";
import { answer } from "./app-answer.ts";
import type { Ctx } from "./app-ctx.ts";

type Reply = { status: number; body: unknown };
const refusal = (status: number, error: string): Reply => ({ status, body: { error } });

/** A batch item's save-as-a-ruling offer, as an API caller sends it: the wording (absent, the proposed one) and the scope picked. */
type BatchRuling = { wording?: string; scope?: string };

/** Pure: the offer for one batch item, checked; undefined when it carries none. Throws on a malformed one. */
function batchRulingOf(rulings: unknown, id: string): BatchRuling | undefined {
	if (rulings === undefined || rulings === null) return undefined;
	if (typeof rulings !== "object" || Array.isArray(rulings)) throw Error("rulings must be an object keyed by item id");
	const r = (rulings as Record<string, unknown>)[id];
	if (r === undefined) return undefined;
	if (!r || typeof r !== "object") throw Error(`rulings.${id} must be {wording?, scope?}`);
	const { wording, scope, ...extra } = r as Record<string, unknown>;
	if (
		Object.keys(extra).length ||
		(wording !== undefined && typeof wording !== "string") ||
		(scope !== undefined && typeof scope !== "string")
	)
		throw Error(`rulings.${id} must be {wording?, scope?}`);
	return { ...(wording !== undefined ? { wording } : {}), ...(scope !== undefined ? { scope } : {}) };
}

/** Pure: why Accept all skips an item it may not answer: a secret, one already answered, a flagged risk declaration, or no recommendation. */
const skipReason = (i: QuestionState): string =>
	i.secret
		? "a secret"
		: i.status !== "open"
			? "already answered"
			: riskFlag(i.risk).flagged
				? "a flagged risk declaration: answer it on its own"
				: "no recommendation";

/** One item of a batch, answered with its recommendation and, when the batch ticked it, its ruling. Undefined when answered, else why it was skipped. */
async function acceptOne(ctx: Ctx, id: string, ruling: BatchRuling | undefined): Promise<string | undefined> {
	const i = ctx.state().get(id);
	if (!i) return "no such item";
	if (i.kind === "only-you") return "only you can answer this one";
	if (!batchable(i) || i.recommended === undefined) return skipReason(i);
	const save = ruling
		? {
				saveRuling: true,
				...(ruling.wording !== undefined ? { rulingWording: ruling.wording } : {}),
				...(ruling.scope !== undefined ? { rulingScope: ruling.scope } : {}),
			}
		: {};
	const r = await answer(ctx, id, { choice: i.recommended, ...save }, { by: "batch" });
	return r.status === 200 ? undefined : String((r.body as { error?: string }).error);
}

/** Every listed item with its recommendation; `rulings`, by item id, saves a ruling with an answer. The Decisions page sends none (#261). */
export async function acceptAll(ctx: Ctx, ids: unknown, rulings?: unknown): Promise<Reply> {
	if (!Array.isArray(ids)) return refusal(400, "ids must be a list");
	const list = ids.map(String);
	const offers = new Map<string, BatchRuling>();
	try {
		for (const id of list) {
			const r = batchRulingOf(rulings, id);
			if (r) offers.set(id, r);
		}
	} catch (e) {
		return refusal(400, (e as Error).message);
	}
	const answered: string[] = [];
	const skipped: { id: string; why: string }[] = [];
	for (const id of list) {
		const why = await acceptOne(ctx, id, offers.get(id));
		if (why === undefined) answered.push(id);
		else skipped.push({ id, why });
	}
	return { status: 200, body: { answered, skipped } };
}

// ---- the JSON API -------------------------------------------------------------------------------------
