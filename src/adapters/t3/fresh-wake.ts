/**
 * A wake that starts on a fresh context (#151, #153). T3's scheduled-task webhook cannot take `freshContext` per POST (only the task's own
 * `freshSession` mode, fixed for every run), so a fresh wake goes over RPC as one dispatch command with `freshContext: true` (ping.ts
 * `createRpcWakeSend`), carrying the text the webhook's task prompt would have made of it (wake-render.ts). Everything else goes through
 * the webhook as before.
 *
 * Inert while the feature is off: with `enabled` false and no record for the delivery id, a wake goes through the webhook exactly as it did
 * before this module existed, and nothing is written.
 *
 * ONE delivery id, ONE transport, for its whole life. Before the first attempt of a wake the transport it will use is written to the
 * database (`Transports`, one small record per wake), and every later attempt, in this process or after a restart or an operator's retry, uses
 * that transport and no other. A wake that already has attempts behind it and no record went by the webhook (the feature was off), so it is
 * put on the webhook when the relay first prepares it: the row keeps the time of its last attempt through a retry, which is how that history
 * is known. The record changes only on proof that nothing landed: from RPC to the webhook after T3's own failure (a typed refusal), or when
 * no dispatch was ever begun for this wake (no token, no connection). A connection that fails on a retry proves nothing about an earlier
 * attempt, a lost reply proves nothing either, and the webhook has no refusal that could move a wake to RPC: it stays on the webhook.
 *
 * Each record notes whether a send was really started (`attemptedAt`: the webhook's, written just before the request; for RPC `dispatchedAt`
 * with the thread it went to). The relay dead-letters a wake only when one was (`attempted`): a crash on the last counted attempt, or a wait
 * that never became a send, gives the attempt back instead.
 *
 * An RPC wake whose dispatch has begun is settled against T3's own record, in THAT thread, before it is sent again: its message is in the
 * thread (it landed: delivered; nothing is sent, so no news or rights that would have ridden in this attempt count as sent), or it is not there
 * two minutes after the attempt (it did not: sent again). While T3 cannot say, or the thread is unknown, the wake WAITS: in `prepare` before an
 * attempt is counted, and, if the record becomes unreadable between prepare and send, as a result that sent nothing (`unsent`), which gives
 * the attempt back.
 */
import type { WakeResult, WakeSendOptions, WakeTransport } from "../../core/delivery/deliver.ts";
import { type PrepareResult, preparationFailed } from "../../core/delivery/preflight.ts";
import type { WakeSend } from "./ping.ts";
import { renderWakePrompt } from "./wake-render.ts";

/** How long an unanswered dispatch is given to appear in T3's projection before it is taken as not landed. */
export const LANDING_GRACE_MS = 2 * 60_000;
/** How long a SETTLED wake's transport is remembered: a delivered row is never sent again. A live wake's is kept for as long as it is live. */
const KEEP_MS = 3 * 24 * 60 * 60_000;
/** The settled records are looked for at most this often. */
const SWEEP_EVERY_MS = 60 * 60_000;
/** How long a wake waits before it asks T3's record again, when that record could not be read. */
const RECHECK_MS = 30_000;

/**
 * The transport chosen for one delivery id and when; whether a send was really started (`attemptedAt`: the webhook's, written just before
 * the request); and, for RPC, the dispatch last begun for it (written before the request is made) with the thread it went to.
 */
export type TransportRecord = {
	via: "rpc" | "webhook";
	at: number;
	attemptedAt?: number;
	dispatchedAt?: number;
	thread?: string;
	/** The delivery ids of the held news that rode in that dispatch, so a receipt settles exactly those. */
	carried?: string[];
};
/**
 * The records, persisted by the caller (a restart must not forget them), ONE PER WAKE: a write touches only its own wake's record, however
 * many dead letters are waiting. `sweep` deletes the records `drop` names.
 */
export type Transports = {
	get(id: string): TransportRecord | undefined;
	put(id: string, rec: TransportRecord): void;
	sweep(drop: (id: string, rec: TransportRecord) => boolean): void;
};

export type FreshWakeDeps = {
	/** Whether the feature is on now (`freshContext` is not `off`), read fresh. Off: a wake with no record goes by webhook and leaves none. */
	enabled?: () => boolean;
	/** The docs/steward-wake-prompt.md template, read fresh. Empty: nothing can be rendered, and the wake goes by webhook. */
	template: () => string;
	/** The Steward thread when the send names none (the generation snapshot's thread is preferred). */
	steward: () => string | undefined;
	/** One dispatch. `onDispatch` runs just before the request is made, and nothing sent before it counts as dispatched. */
	send: (
		threadId: string,
		text: string,
		seed: string,
		o: { fresh: boolean; onDispatch: () => void },
	) => Promise<WakeSend>;
	/** Whether the message of this delivery id is in that thread now: T3's own record. */
	landed: (threadId: string, deliveryId: string) => "yes" | "no" | "unknown";
	/** Whether the wake with this delivery id is still live (pending or dead-lettered): its record is never swept. */
	live?: (deliveryId: string) => boolean;
	/** Whether an attempt of this wake was made before the one now being prepared (the row keeps the time of its last attempt through a retry). */
	earlier?: (deliveryId: string) => boolean;
	transports: Transports;
	now?: () => number;
	log?: (event: string, data?: Record<string, unknown>) => void;
};

/** A result that sent nothing and settled nothing: the relay gives the attempt back and waits. */
const waiting = (error: string, retryAfterMs = RECHECK_MS): WakeResult => ({
	ok: false,
	error,
	unsent: true,
	retryAfterMs,
});

type Attempt = { id: string; message: string; thread: string | undefined; fresh: boolean; carried: string[] };
type Ctx = {
	d: FreshWakeDeps;
	now: () => number;
	sweptAt: number;
	get: (id: string) => TransportRecord | undefined;
	put: (id: string, rec: TransportRecord) => void;
	mark: (id: string, patch: Partial<TransportRecord>) => void;
};

/**
 * What an earlier RPC dispatch of this wake became, asked of the thread it went to (not the one this attempt would use: a Steward switch moves
 * the thread): `landed`, `gone` (not there after the grace), `wait` (not there yet), or `unknown` (T3's record cannot be read, or the record
 * names no thread: where the dispatch went is not known, so its absence from the current thread proves nothing).
 */
function outcomeOf(
	c: Ctx,
	rec: TransportRecord,
	id: string,
	thread: string | undefined,
): "landed" | "gone" | "wait" | "unknown" {
	if (!rec.thread) return thread && c.d.landed(thread, id) === "yes" ? "landed" : "unknown";
	const seen = c.d.landed(rec.thread, id);
	if (seen === "yes") return "landed";
	if (seen === "unknown") return "unknown";
	return c.now() - (rec.dispatchedAt ?? 0) < LANDING_GRACE_MS ? "wait" : "gone";
}

/** The answer for a wake with an RPC dispatch already begun, once T3's record says what became of it; undefined when it is gone and this attempt starts over. */
function settled(c: Ctx, a: Attempt, rec: TransportRecord): WakeResult | undefined {
	const out = outcomeOf(c, rec, a.id, a.thread);
	if (out === "landed") {
		c.d.log?.("wake-fresh-landed", { deliveryId: a.id });
		return { ok: true, settled: true, carried: rec.carried ?? [] };
	}
	return out === "gone" ? undefined : waiting("an earlier send of this wake over RPC is unconfirmed");
}

/** The wake's one switch of transport, recorded before the webhook send it allows. */
function toWebhook(c: Ctx, a: Attempt, reason: string, send: () => Promise<WakeResult>): Promise<WakeResult> {
	c.put(a.id, { via: "webhook", at: c.now() });
	c.d.log?.("wake-fresh-fallback", { deliveryId: a.id, reason });
	return send();
}

/** What an RPC send's outcome allows: delivered, nothing sent, or the switch to the webhook, only on T3's own refusal or when no dispatch of this wake ever began. */
function afterRpc(
	c: Ctx,
	a: Attempt,
	res: WakeSend,
	byWebhook: () => Promise<WakeResult>,
): Promise<WakeResult> | WakeResult {
	if (res.outcome === "sent") return { ok: true };
	if (res.outcome === "unknown") return { ok: false, error: "the send over RPC is not confirmed" };
	const neverDispatched = c.get(a.id)?.dispatchedAt === undefined;
	if (res.outcome === "refused" || neverDispatched)
		return toWebhook(c, a, `the send over RPC was ${res.outcome}`, byWebhook);
	return waiting("the send over RPC was not accepted; it is retried over RPC");
}

async function viaRpc(
	c: Ctx,
	a: Attempt,
	rec: TransportRecord,
	byWebhook: () => Promise<WakeResult>,
): Promise<WakeResult> {
	const began = rec.dispatchedAt !== undefined;
	const template = c.d.template();
	if (!a.thread || !template) {
		return began
			? waiting("an earlier send of this wake went over RPC and cannot be repeated now")
			: toWebhook(c, a, a.thread ? "no wake template" : "no Steward thread", byWebhook);
	}
	const answer = began ? settled(c, a, rec) : undefined;
	if (answer) return answer;
	const thread = a.thread;
	const text = renderWakePrompt(template, { message: a.message, deliveryId: a.id });
	const res = await c.d.send(thread, text, a.id, {
		fresh: a.fresh,
		onDispatch: () => c.mark(a.id, { via: "rpc", dispatchedAt: c.now(), thread, carried: a.carried }),
	});
	return afterRpc(c, a, res, byWebhook);
}

/**
 * The wake waits, before any attempt is counted, while an RPC dispatch it already made cannot be settled: T3's record cannot be read, or has
 * not had its grace. A failure here spends no attempt (the relay's preparation gate).
 */
function holdFor(c: Ctx, deliveryId: string | undefined, thread: string | undefined): PrepareResult | undefined {
	const rec = deliveryId ? c.get(deliveryId) : undefined;
	if (!deliveryId || rec?.via !== "rpc" || rec.dispatchedAt === undefined) return undefined;
	const out = outcomeOf(c, rec, deliveryId, thread);
	if (out === "unknown") return { ...preparationFailed("unreachable"), retryAfterMs: RECHECK_MS };
	if (out === "wait") {
		const left = Math.max(1000, LANDING_GRACE_MS - (c.now() - rec.dispatchedAt));
		return { ...preparationFailed("busy"), retryAfterMs: left };
	}
	return undefined;
}

/** The settled wakes' records, deleted once old: at most once an hour, and never a live wake's. */
function sweep(c: Ctx): void {
	if (c.now() - c.sweptAt < SWEEP_EVERY_MS) return;
	c.sweptAt = c.now();
	c.d.transports.sweep((id, r) => c.now() - r.at >= KEEP_MS && c.d.live?.(id) !== true);
}

/** The webhook transport, plus the ability to start a wake fresh when the relay asks. */
export function freshWake(transport: WakeTransport, d: FreshWakeDeps): WakeTransport {
	// Object.assign below replaces `send` and `prepare` on this very object (it keeps `ready` and `target`), so the originals are captured first.
	const web = { send: transport.send.bind(transport), prepare: transport.prepare?.bind(transport) };
	const now = d.now ?? Date.now;
	const c: Ctx = {
		d,
		now,
		sweptAt: now(),
		get: (id) => d.transports.get(id),
		put: (id, rec) => {
			d.transports.put(id, rec);
			sweep(c);
		},
		mark: (id, patch) => d.transports.put(id, { ...(d.transports.get(id) ?? { via: "rpc", at: now() }), ...patch }),
	};
	return Object.assign(transport, {
		fresh: true,
		attempted: (id: string, since = 0): boolean | undefined => {
			const rec = d.transports.get(id);
			if (!rec) return undefined;
			// A send started in the LATEST counted attempt (at or after it began): an earlier attempt's send does not pay for a later attempt's crash.
			const at = rec.via === "rpc" ? rec.dispatchedAt : rec.attemptedAt;
			return at !== undefined && at >= since;
		},
		prepare: async (threadId?: string, target?: string, deliveryId?: string): Promise<PrepareResult> => {
			const base = web.prepare ? await web.prepare(threadId, target, deliveryId) : { ok: true as const };
			if (!base.ok) return base;
			// A wake with attempts behind it and no record went by webhook (the feature was off, or the record is gone): it stays there.
			if (deliveryId && !c.get(deliveryId) && d.enabled?.() !== false && d.earlier?.(deliveryId))
				c.put(deliveryId, { via: "webhook", at: now() });
			return holdFor(c, deliveryId, threadId ?? d.steward()) ?? base;
		},
		send: async (deliveryId: string, message: string, opts?: WakeSendOptions): Promise<WakeResult> => {
			const thread = opts?.thread ?? d.steward();
			const { freshContext, thread: _thread, carried, ...plain } = opts ?? {};
			const webhook = () => {
				// Just before the request: a send of this wake has really been started (a recorded wake only; off, nothing is written).
				if (c.get(deliveryId)) c.mark(deliveryId, { via: "webhook", attemptedAt: now() });
				return web.send(deliveryId, message, Object.keys(plain).length ? plain : undefined);
			};
			let rec = c.get(deliveryId);
			// Off, and nothing on record: the wake path as it was, with nothing written.
			if (!rec && d.enabled && !d.enabled()) return webhook();
			if (!rec) {
				// Chosen, and written, before anything is sent.
				rec = { via: freshContext && thread && d.template() ? "rpc" : "webhook", at: now() };
				c.put(deliveryId, rec);
			}
			if (rec.via === "webhook") return webhook();
			return viaRpc(
				c,
				{ id: deliveryId, message, thread, fresh: freshContext === true, carried: [...(carried ?? [])] },
				rec,
				webhook,
			);
		},
	});
}
