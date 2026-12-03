/**
 * A wake that starts on a fresh context (#151). T3's scheduled-task webhook cannot take `freshContext` per POST (only the task's own
 * `freshSession` mode, fixed for every run), so a fresh wake goes over RPC as one dispatch command with `freshContext: true` (ping.ts
 * `createRpcWakeSend`), carrying the text the webhook's task prompt would have made of it (wake-render.ts). Everything else goes through
 * the webhook as before.
 *
 * The transport is STICKY per delivery id. Before the first attempt of a wake the transport it will use is written to the database
 * (`Transports`), and every later attempt, in this process or after a restart, uses that transport and no other. The record changes only on
 * proof that nothing landed: from RPC to the webhook when T3 answered the dispatch with its own failure (a typed refusal), or when no
 * dispatch was ever begun for this wake (no token, no connection). A connection that fails on a retry proves nothing about an earlier
 * attempt, a lost reply proves nothing either, and the webhook has no refusal that could move a wake to RPC: it stays on the webhook.
 *
 * An RPC wake whose dispatch has begun (recorded BEFORE the request is made) is settled against T3's own record before it is sent again:
 * its message is in the thread (it landed: delivered), or it is not there two minutes after the attempt (it did not: sent again over RPC).
 * So a restart between an accepted dispatch and the relay's commit, or a reply lost on the way back, never produces a second transport.
 */
import type { WakeResult, WakeSendOptions, WakeTransport } from "../../core/delivery/deliver.ts";
import type { WakeSend } from "./ping.ts";
import { renderWakePrompt } from "./wake-render.ts";

/** How long an unanswered dispatch is given to appear in T3's projection before it is taken as not landed. */
export const LANDING_GRACE_MS = 2 * 60_000;
/** How long a delivery id's transport is remembered: well past any retry, since a delivered row is never sent again. */
const KEEP_MS = 3 * 24 * 60 * 60_000;

/** The transport chosen for one delivery id, when, and when an RPC dispatch last began (written before the request is made). */
export type TransportRecord = { via: "rpc" | "webhook"; at: number; dispatchedAt?: number };
/** The records, persisted by the caller: a restart must not forget them. */
export type Transports = {
	read(): Record<string, TransportRecord>;
	write(all: Record<string, TransportRecord>): void;
};

export type FreshWakeDeps = {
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
	/** Whether the message of this delivery id is in the thread now: T3's own record. */
	landed: (threadId: string, deliveryId: string) => "yes" | "no" | "unknown";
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

/** The answer for a wake with an RPC dispatch already begun, once T3's record says what became of it; undefined when it is gone and this attempt starts over. */
function settled(c: Ctx, a: Attempt, rec: TransportRecord): WakeResult | undefined {
	const unsure = unconfirmed("an earlier send of this wake over RPC is unconfirmed");
	if (!a.thread) return unsure;
	const seen = c.d.landed(a.thread, a.id);
	if (seen === "yes") {
		c.d.log?.("wake-fresh-landed", { deliveryId: a.id });
		return { ok: true };
	}
	return seen === "unknown" || c.now() - (rec.dispatchedAt ?? 0) < LANDING_GRACE_MS ? unsure : undefined;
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
	const text = renderWakePrompt(template, { message: a.message, deliveryId: a.id });
	const res = await c.d.send(a.thread, text, a.id, {
		fresh: a.fresh,
		onDispatch: () => c.put(a.id, { ...(c.get(a.id) ?? rec), via: "rpc", dispatchedAt: c.now() }),
	});
	return afterRpc(c, a, res, byWebhook);
}

/** The webhook transport, plus the ability to start a wake fresh when the relay asks. */
export function freshWake(transport: WakeTransport, d: FreshWakeDeps): WakeTransport {
	// Object.assign below replaces `send` on this very object (it keeps `ready`, `target` and `prepare`), so the webhook's own is captured first.
	const web = { send: transport.send.bind(transport) };
	const now = d.now ?? Date.now;
	const c: Ctx = {
		d,
		now,
		get: (id) => d.transports.read()[id],
		put: (id, rec) => {
			const kept = Object.entries(d.transports.read()).filter(([, r]) => now() - r.at < KEEP_MS);
			d.transports.write({ ...Object.fromEntries(kept), [id]: rec });
		},
	};
	return Object.assign(transport, {
		fresh: true,
		send: async (deliveryId: string, message: string, opts?: WakeSendOptions): Promise<WakeResult> => {
			const thread = opts?.thread ?? d.steward();
			const { freshContext, thread: _thread, ...plain } = opts ?? {};
			const byWebhook = () => web.send(deliveryId, message, Object.keys(plain).length ? plain : undefined);
			// The transport is chosen, and written, before anything is sent; it then stays.
			const rec: TransportRecord = c.get(deliveryId) ?? {
				via: freshContext && thread && d.template() ? "rpc" : "webhook",
				at: now(),
			};
			if (!c.get(deliveryId)) c.put(deliveryId, rec);
			if (rec.via === "webhook") return byWebhook();
			return viaRpc(c, { id: deliveryId, message, thread, fresh: freshContext === true }, rec, byWebhook);
		},
	});
}
