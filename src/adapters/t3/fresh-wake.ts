/**
 * A wake that starts on a fresh context (#151, #153). T3's scheduled-task webhook cannot take `freshContext` per POST (only the task's own
 * `freshSession` mode, fixed for every run), so a fresh wake goes over RPC as one dispatch command with `freshContext: true` (ping.ts
 * `createRpcWakeSend`), carrying the text the webhook's task prompt would have made of it (wake-render.ts). Everything else goes through
 * the webhook as before.
 *
 * Inert while the feature is off: with `enabled` false and no record for the delivery id, a wake goes through the webhook exactly as it did
 * before this module existed, and nothing is written.
 *
 * The transport is STICKY per delivery id. Before the first attempt of a wake the transport it will use is written to the database
 * (`Transports`), and every later attempt, in this process or after a restart, uses that transport and no other. The record changes only on
 * proof that nothing landed: from RPC to the webhook when T3 answered the dispatch with its own failure (a typed refusal), or when no
 * dispatch was ever begun for this wake (no token, no connection). A connection that fails on a retry proves nothing about an earlier
 * attempt, a lost reply proves nothing either, and the webhook has no refusal that could move a wake to RPC: it stays on the webhook.
 * A record is kept for as long as its wake is live (pending or dead-lettered, so an operator's retry a week later still finds it) and
 * pruned only once the wake is settled and old. A wake with attempts behind it and no record went by the webhook (the feature was off), so it
 * stays on it.
 *
 * An RPC wake whose dispatch has begun (recorded BEFORE the request is made, with the thread it went to) is settled against T3's own record,
 * in THAT thread, before it is sent again: its message is in the thread (it landed: delivered), or it is not there two minutes after the
 * attempt (it did not: sent again). While T3 cannot say, the wake WAITS before any attempt is counted (`prepare`), so an unreadable record
 * never spends the retry budget or dead-letters a wake that was never sent.
 */
import type { WakeResult, WakeSendOptions, WakeTransport } from "../../core/delivery/deliver.ts";
import { type PrepareResult, preparationFailed } from "../../core/delivery/preflight.ts";
import type { WakeSend } from "./ping.ts";
import { renderWakePrompt } from "./wake-render.ts";

/** How long an unanswered dispatch is given to appear in T3's projection before it is taken as not landed. */
export const LANDING_GRACE_MS = 2 * 60_000;
/** How long a SETTLED wake's transport is remembered: a delivered row is never sent again. A live wake's is kept for as long as it is live. */
const KEEP_MS = 3 * 24 * 60 * 60_000;
/** How long a wake waits before it asks T3's record again, when that record could not be read. */
const RECHECK_MS = 30_000;

/** The transport chosen for one delivery id, when, and the RPC dispatch last begun for it (written before the request is made) with its thread. */
export type TransportRecord = { via: "rpc" | "webhook"; at: number; dispatchedAt?: number; thread?: string };
/** The records, persisted by the caller: a restart must not forget them. */
export type Transports = {
	read(): Record<string, TransportRecord>;
	write(all: Record<string, TransportRecord>): void;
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
	/** Whether the wake with this delivery id is still live (pending or dead-lettered): its record is never pruned. */
	live?: (deliveryId: string) => boolean;
	/** How many attempts the wake has had, this one included; more than one with no record means the earlier ones went by webhook. */
	attempts?: (deliveryId: string) => number;
	transports: Transports;
	now?: () => number;
	log?: (event: string, data?: Record<string, unknown>) => void;
};

const unconfirmed = (error: string): WakeResult => ({ ok: false, error });

type Attempt = { id: string; message: string; thread: string | undefined; fresh: boolean };
type Ctx = {
	d: FreshWakeDeps;
	now: () => number;
	get: (id: string) => TransportRecord | undefined;
	put: (id: string, rec: TransportRecord) => void;
};

/**
 * What an earlier RPC dispatch of this wake became, asked of the thread it went to (not the one this attempt would use: a Steward switch
 * moves the thread): `landed`, `gone` (not there after the grace), `wait` (not there yet), or `unknown` (T3's record cannot be read).
 */
function outcomeOf(
	c: Ctx,
	rec: TransportRecord,
	id: string,
	thread: string | undefined,
): "landed" | "gone" | "wait" | "unknown" {
	const where = rec.thread ?? thread;
	if (!where) return "unknown";
	const seen = c.d.landed(where, id);
	if (seen === "yes") return "landed";
	if (seen === "unknown") return "unknown";
	return c.now() - (rec.dispatchedAt ?? 0) < LANDING_GRACE_MS ? "wait" : "gone";
}

/** The answer for a wake with an RPC dispatch already begun, once T3's record says what became of it; undefined when it is gone and this attempt starts over. */
function settled(c: Ctx, a: Attempt, rec: TransportRecord): WakeResult | undefined {
	const out = outcomeOf(c, rec, a.id, a.thread);
	if (out === "landed") {
		c.d.log?.("wake-fresh-landed", { deliveryId: a.id });
		return { ok: true };
	}
	return out === "gone" ? undefined : unconfirmed("an earlier send of this wake over RPC is unconfirmed");
}

/** The wake's one switch of transport, recorded before the webhook send it allows. */
function toWebhook(c: Ctx, a: Attempt, reason: string, send: () => Promise<WakeResult>): Promise<WakeResult> {
	c.put(a.id, { via: "webhook", at: c.now() });
	c.d.log?.("wake-fresh-fallback", { deliveryId: a.id, reason });
	return send();
}

/** What an RPC send's outcome allows: delivered, unconfirmed, or the switch to the webhook, only on T3's own refusal or when no dispatch of this wake ever began. */
function afterRpc(
	c: Ctx,
	a: Attempt,
	res: WakeSend,
	byWebhook: () => Promise<WakeResult>,
): Promise<WakeResult> | WakeResult {
	if (res.outcome === "sent") return { ok: true };
	if (res.outcome === "unknown") return unconfirmed("the send over RPC is not confirmed");
	const neverDispatched = c.get(a.id)?.dispatchedAt === undefined;
	if (res.outcome === "refused" || neverDispatched)
		return toWebhook(c, a, `the send over RPC was ${res.outcome}`, byWebhook);
	return unconfirmed("the send over RPC was not accepted; it is retried over RPC");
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
			? unconfirmed("an earlier send of this wake went over RPC and cannot be repeated now")
			: toWebhook(c, a, a.thread ? "no wake template" : "no Steward thread", byWebhook);
	}
	const answer = began ? settled(c, a, rec) : undefined;
	if (answer) return answer;
	const thread = a.thread;
	const text = renderWakePrompt(template, { message: a.message, deliveryId: a.id });
	const res = await c.d.send(thread, text, a.id, {
		fresh: a.fresh,
		onDispatch: () => c.put(a.id, { ...(c.get(a.id) ?? rec), via: "rpc", dispatchedAt: c.now(), thread }),
	});
	return afterRpc(c, a, res, byWebhook);
}

/** The records worth keeping: every live wake's, whatever its age, and a settled wake's for KEEP_MS. */
function pruned(c: Ctx, all: Record<string, TransportRecord>): [string, TransportRecord][] {
	return Object.entries(all).filter(([id, r]) => c.now() - r.at < KEEP_MS || c.d.live?.(id) === true);
}

/**
 * The wake waits, before any attempt is counted, while an RPC dispatch it already made cannot be settled: T3's record cannot be read, or has
 * not had its grace. A failure here spends no attempt (the relay's preparation gate), so it can never dead-letter a wake that was not sent.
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

/** The webhook transport, plus the ability to start a wake fresh when the relay asks. */
export function freshWake(transport: WakeTransport, d: FreshWakeDeps): WakeTransport {
	// Object.assign below replaces `send` and `prepare` on this very object (it keeps `ready` and `target`), so the originals are captured first.
	const web = { send: transport.send.bind(transport), prepare: transport.prepare?.bind(transport) };
	const now = d.now ?? Date.now;
	const c: Ctx = {
		d,
		now,
		get: (id) => d.transports.read()[id],
		put: (id, rec) => d.transports.write({ ...Object.fromEntries(pruned(c, d.transports.read())), [id]: rec }),
	};
	return Object.assign(transport, {
		fresh: true,
		prepare: async (threadId?: string, target?: string, deliveryId?: string): Promise<PrepareResult> => {
			const base = web.prepare ? await web.prepare(threadId, target, deliveryId) : { ok: true as const };
			return base.ok ? (holdFor(c, deliveryId, threadId ?? d.steward()) ?? base) : base;
		},
		send: async (deliveryId: string, message: string, opts?: WakeSendOptions): Promise<WakeResult> => {
			const thread = opts?.thread ?? d.steward();
			const { freshContext, thread: _thread, ...plain } = opts ?? {};
			const byWebhook = () => web.send(deliveryId, message, Object.keys(plain).length ? plain : undefined);
			let rec = c.get(deliveryId);
			// Off, and nothing on record: the wake path as it was, with nothing written.
			if (!rec && d.enabled && !d.enabled()) return byWebhook();
			if (!rec) {
				// Chosen, and written, before anything is sent. A wake with attempts behind it and no record went by webhook: it stays there.
				const wantsRpc = freshContext && thread && d.template() && (d.attempts?.(deliveryId) ?? 1) <= 1;
				rec = { via: wantsRpc ? "rpc" : "webhook", at: now() };
				c.put(deliveryId, rec);
			}
			if (rec.via === "webhook") return byWebhook();
			return viaRpc(c, { id: deliveryId, message, thread, fresh: freshContext === true }, rec, byWebhook);
		},
	});
}
