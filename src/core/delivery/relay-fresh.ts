/**
 * Fresh-context wakes at the send gate (#151, src/core/steward/fresh-context.ts for the policy). A Steward wake that starts a new session
 * holds none of the rights or rulings, so it goes fresh only when the full rights ride INSIDE its own POST (`rightsInline`): the rights record
 * is dropped first (the same epoch bump a compaction makes), so the existing inline path finds the gap and composes the block.
 * A wake that cannot carry them (rights unreadable, undelivered, sent alone, or past the size cap with the pointer) goes as it always did.
 */
import { continuityNote, continuityProblems, freshDecision, freshPointer } from "../steward/fresh-context.ts";
import { invalidateRights } from "../steward/rights-sent.ts";
import { exceedsEncodedCap } from "../steward/steward-types.ts";
import type { OutboxRow } from "../store/store-wakes.ts";
import { DELIVERY_ID_LINE } from "./deliver.ts";
import { readRightsNow } from "./relay-compose.ts";
import type { Ctx, InlineRights, Lane } from "./relay-ctx.ts";

/** Kinds that must keep the Steward's own conversation: a hand-off is written by the session that holds it, and the others are not ordinary wakes. */
const NEVER_FRESH = new Set(["handoff", "transfer", "rights", "compact"]);
/** A row of that kind, or a digest carrying a member of that kind (two transfers batch into a `digest`, so the row's own kind is not enough). */
const isKept = (row: OutboxRow): boolean =>
	(row.kind !== undefined && NEVER_FRESH.has(row.kind)) ||
	row.members.some((m) => m.kind !== undefined && NEVER_FRESH.has(m.kind));

/** `notReady` lists why the continuity files cannot be relied on yet (fresh-context.ts): the wake then goes on the session with a note. */
export type FreshStart = { reason: string; tokens?: number; notReady?: string[] };

/**
 * Whether this attempt wants a fresh start, and, if so, the rights record is dropped so the row picks the full block up. Call it before the
 * rights are settled. A policy of `off`, a lane that is not the Steward's, a prerequisite, a transport that cannot start fresh, `rightsInline` off
 * or no `rightsNow` all return undefined without reading anything.
 */
export async function freshStart(
	r: Ctx,
	l: Lane,
	row: OutboxRow,
	a: { prerequisite: boolean; steward: string | undefined },
): Promise<FreshStart | undefined> {
	const cfg = r.d.freshContext;
	const { rightsNow } = r.d;
	if (!cfg || cfg.policy === "off" || a.prerequisite || l.desk || !l.wake.fresh || !rightsNow || !r.d.rightsInline)
		return undefined;
	if (isKept(row)) return undefined;
	let tokens: number | undefined;
	if (cfg.policy === "threshold") {
		const now = await readRightsNow(r, row, () => rightsNow(a.steward ? { steward: a.steward } : undefined));
		tokens = now?.used;
	}
	const d = freshDecision(cfg, tokens);
	if (!d.fresh) {
		r.d.log("wake-fresh-skipped", {
			deliveryId: row.deliveryId,
			kind: row.kind,
			policy: cfg.policy,
			reason: d.reason,
			...(tokens !== undefined ? { contextTokens: tokens } : {}),
			thresholdTokens: cfg.thresholdTokens,
		});
		return undefined;
	}
	const notReady = continuityProblems(cfg.state);
	if (notReady.length) return { reason: d.reason, ...(tokens !== undefined ? { tokens } : {}), notReady };
	invalidateRights(r.store);
	return { reason: d.reason, ...(tokens !== undefined ? { tokens } : {}) };
}

/** Whether the full rights block rides inside this POST: a fresh session has none, so nothing else makes the start safe. */
const carriesFullRights = (inline: InlineRights | undefined): boolean =>
	Boolean(
		inline?.text && !inline.unreadable && !inline.undelivered && !inline.sentAlone && !inline.prepend && inline.stamp,
	);

/** Pure: the text with a block just before the delivery-id line, which stays last. */
function withBlock(text: string, deliveryId: string, block: string): string {
	const line = DELIVERY_ID_LINE(deliveryId);
	const body = text.replace(line, "").trimEnd();
	return `${body}\n\n${block}\n${line}`;
}

/** The text, or undefined when it would not fit the encoded cap (the wake then goes as it always did). */
const withinCap = (text: string, deliveryId: string): string | undefined =>
	exceedsEncodedCap(text, deliveryId) ? undefined : text;

/** The pointer-bearing text of a fresh start, or undefined when it would not fit. */
const freshText = (text: string, deliveryId: string, state: string): string | undefined =>
	withinCap(withBlock(text, deliveryId, freshPointer(state)), deliveryId);

/**
 * After the rights are settled: whether this POST really starts fresh, and its text. A fresh start needs the full rights inside the POST and the
 * pointer within the size cap; otherwise the wake goes as it always did (`own` is the text it would have gone with, undefined for the row's own).
 * Logged either way when the policy asked for one (`wake-fresh`, `wake-fresh-skipped`), with the context size read, so the log shows what each
 * wake started from.
 */
export function settleFresh(
	r: Ctx,
	row: OutboxRow,
	a: { want: FreshStart | undefined; inline: InlineRights | undefined; text: string; own: string | undefined },
): { text: string | undefined; fresh: boolean } {
	const cfg = r.d.freshContext;
	if (!a.want || !cfg) return { text: a.own, fresh: false };
	const { notReady } = a.want;
	const fitted = notReady
		? withinCap(withBlock(a.text, row.deliveryId, continuityNote(cfg.state, notReady)), row.deliveryId)
		: carriesFullRights(a.inline)
			? freshText(a.text, row.deliveryId, cfg.state)
			: undefined;
	const fresh = fitted !== undefined && !notReady;
	r.d.log(fresh ? "wake-fresh" : "wake-fresh-skipped", {
		deliveryId: row.deliveryId,
		kind: row.kind,
		policy: cfg.policy,
		reason: fresh
			? a.want.reason
			: notReady
				? `continuity files not ready: ${notReady.join("; ")}`
				: "the rights or the pointer do not fit in this wake",
		...(a.want.tokens !== undefined ? { contextTokens: a.want.tokens } : {}),
		thresholdTokens: cfg.thresholdTokens,
	});
	return { text: fitted ?? a.own, fresh };
}
