/**
 * Fresh-context wakes at the send gate (#151, src/core/steward/fresh-context.ts for the policy). A Steward wake that starts a new session
 * holds none of the rights or rulings, so it goes fresh only when the full rights ride INSIDE its own POST (`rightsInline`): `send` passes
 * `forceFull` to `inlineRights` instead of mutating `rights-sent` upfront, so a fallback to the webhook never leaves the current session's
 * record invalidated. A wake that cannot carry them (rights unreadable, undelivered, sent alone, or past the size cap with the pointer) goes
 * as it always did. A wake that does go fresh is minted as one immutable command and sent by the fresh lane (relay-fresh-lane.ts); the webhook
 * never starts one.
 */
import { continuityNote, continuityProblems, freshDecision, freshPointer } from "../steward/fresh-context.ts";
import { loadRightsSent, RIGHTS_SENT_KEY } from "../steward/rights-sent.ts";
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
/** True when `freshStart` wants this wake to start a fresh session (ready to carry full rights and pointer). */
export const wantsFresh = (f: FreshStart | undefined): boolean => Boolean(f && !f.notReady);

/** True when a fresh wake for this Steward was already accepted/minted on `contextSession` and T3 has not switched away from it yet. */
function freshQueuedOn(
	r: Ctx,
	contextSession: string | undefined,
	steward: { rights?: string; thread?: string },
): boolean {
	if (!contextSession) return false;
	const raw = r.store.state.get<{ queuedFresh?: { contextSession?: string; steward?: string } }>(RIGHTS_SENT_KEY);
	const queued = raw?.queuedFresh;
	if (queued?.contextSession === contextSession && (!steward.rights || queued.steward === steward.rights)) return true;
	const sent = loadRightsSent(r.store);
	if (sent?.freshFrom?.contextSession === contextSession && (!steward.rights || sent.steward === steward.rights))
		return true;
	return r.store.fresh
		.unresolved()
		.some(
			(c) =>
				c.stamp?.freshFrom?.contextSession === contextSession &&
				(!steward.thread || c.threadId === steward.thread) &&
				r.store.wakes.find(c.deliveryId)?.status === "pending",
		);
}

function logFreshSkipped(
	r: Ctx,
	row: OutboxRow,
	o: { policy: string; reason: string; tokens?: number; thresholdTokens: number },
): undefined {
	r.d.log("wake-fresh-skipped", {
		deliveryId: row.deliveryId,
		kind: row.kind,
		policy: o.policy,
		reason: o.reason,
		...(o.tokens !== undefined ? { contextTokens: o.tokens } : {}),
		thresholdTokens: o.thresholdTokens,
	});
	return undefined;
}

/**
 * Whether this attempt wants a fresh start. Call it before the rights are settled (`send` passes `forceFull` to `inlineRights` when
 * ready, leaving `rights-sent` intact until a fresh command actually mints). A policy of `off`, a lane that is not the Steward's, a
 * prerequisite, a transport that cannot start fresh, `rightsInline` off or no `rightsNow` all return undefined without reading anything.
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
	// The fresh lane owns a wake with a command, or one that has not been tried at all: any other wake has a webhook history and keeps it.
	if (isKept(row) || !r.fresh?.eligible(row)) return undefined;
	let tokens: number | undefined;
	if (cfg.policy === "threshold") {
		const now = await readRightsNow(r, row, () => rightsNow(a.steward ? { steward: a.steward } : undefined));
		tokens = now?.used;
		if (freshQueuedOn(r, now?.contextSession, { rights: now?.steward ?? a.steward, thread: a.steward ?? now?.steward }))
			return logFreshSkipped(r, row, {
				policy: cfg.policy,
				reason: "a fresh wake is already queued for this session",
				tokens,
				thresholdTokens: cfg.thresholdTokens,
			});
	}
	const d = freshDecision(cfg, tokens);
	if (!d.fresh)
		return logFreshSkipped(r, row, {
			policy: cfg.policy,
			reason: d.reason,
			tokens,
			thresholdTokens: cfg.thresholdTokens,
		});
	const notReady = continuityProblems(cfg.state, r.store);
	if (notReady.length) return { reason: d.reason, ...(tokens !== undefined ? { tokens } : {}), notReady };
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

/** What the fresh start of a wake comes to once the rights are settled: `fresh` only when the full rights and the pointer fit, and the text it would go with. */
export type FreshFit = { text: string | undefined; fresh: boolean; event: string; fields: Record<string, unknown> };

/**
 * Pure, after the rights are settled: whether this wake really starts fresh, and its text. A fresh start needs the full rights inside the POST and
 * the pointer within the size cap; otherwise the wake goes as it always did (`own` is the text it would have gone with, undefined for the row's own).
 * `event` and `fields` are what the caller logs (`wake-fresh`, `wake-fresh-skipped`), with the context size read, so the log shows what each wake started from.
 */
export function fitFresh(
	r: Ctx,
	row: OutboxRow,
	a: { want: FreshStart | undefined; inline: InlineRights | undefined; text: string; own: string | undefined },
): FreshFit | undefined {
	const cfg = r.d.freshContext;
	if (!a.want || !cfg) return undefined;
	const { notReady } = a.want;
	const fitted = notReady
		? withinCap(withBlock(a.text, row.deliveryId, continuityNote(cfg.state, notReady)), row.deliveryId)
		: carriesFullRights(a.inline)
			? freshText(a.text, row.deliveryId, cfg.state)
			: undefined;
	const fresh = fitted !== undefined && !notReady;
	return {
		text: fitted ?? a.own,
		fresh,
		event: fresh ? "wake-fresh" : "wake-fresh-skipped",
		fields: {
			deliveryId: row.deliveryId,
			kind: row.kind,
			policy: cfg.policy,
			reason: fresh
				? a.want.reason
				: notReady
					? `continuity not ready: ${notReady.join("; ")}`
					: "the rights or the pointer do not fit in this wake",
			...(a.want.tokens !== undefined ? { contextTokens: a.want.tokens } : {}),
			thresholdTokens: cfg.thresholdTokens,
		},
	};
}

/**
 * The text of a POST that goes by the webhook, which can never start a fresh session: a wake that wanted one goes with the continuity note when the
 * files are not ready, and as it always did otherwise (the pointer is for a fresh session, which this is not). Logged as `wake-fresh-skipped`.
 */
export function settleWebhook(
	r: Ctx,
	row: OutboxRow,
	a: { want: FreshStart | undefined; inline: InlineRights | undefined; text: string; own: string | undefined },
): string | undefined {
	const fit = fitFresh(r, row, a);
	if (!fit) return a.own;
	if (!fit.fresh) {
		r.d.log("wake-fresh-skipped", fit.fields);
		return fit.text;
	}
	r.d.log("wake-fresh-skipped", {
		...fit.fields,
		reason: "no fresh command could be made for this wake: it goes by the webhook",
	});
	return a.own;
}

/**
 * Inside the transaction that records a proven rejection, with one try left: the wake leaves the fresh lane and that try goes by the webhook. T3 refuses a fresh
 * session while the current one still runs background agents or commands, which can outlast the whole budget, and it takes an ordinary message meanwhile: a wake in
 * a full context is worth more than a dead letter. Nothing can be sent twice, since every command of the wake was proven never to have landed.
 */
export function lastTryByWebhook(r: Ctx, row: OutboxRow): void {
	r.store.fresh.leave(row.deliveryId, r.clock());
	r.d.log("wake-fresh-skipped", {
		deliveryId: row.deliveryId,
		kind: row.kind,
		policy: r.d.freshContext?.policy,
		reason: "T3 rejected every fresh command so far: the last try goes by the webhook",
	});
}
