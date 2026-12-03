/**
 * A wake that starts on a fresh context (#151). T3's scheduled-task webhook cannot take `freshContext` per POST (only the task's own
 * `freshSession` mode, fixed for every run), so a fresh wake goes over RPC as one dispatch command with `freshContext: true` (ping.ts
 * `createRpcWakeSend`), carrying the text the webhook's task prompt would have made of it (wake-render.ts). Everything else goes through
 * the webhook as before.
 *
 * ONE delivery id reaches the Steward through ONE transport once it may have landed. An RPC attempt that was dispatched and got no answer
 * is recorded (`attempted`), and from then on no send of that delivery id goes to the webhook, fresh or not, until T3's own record says what
 * became of it: its message is in the thread (it landed: delivered), or it is not there after the projection has had time to show it (it did
 * not: sent again). A connection that fails on a later attempt proves nothing about an earlier one, so it never falls back on its own.
 * Only a first attempt that nothing dispatched (no token, no connection), or that T3 explicitly refused, falls back to the webhook.
 */
import type { WakeResult, WakeSendOptions, WakeTransport } from "../../core/delivery/deliver.ts";
import type { WakeSend } from "./ping.ts";
import { renderWakePrompt } from "./wake-render.ts";

/** How long an unanswered dispatch is given to appear in T3's projection before it is taken as not landed. */
export const LANDING_GRACE_MS = 2 * 60_000;
const KEEP_MS = 7 * 24 * 60 * 60_000;

/** The delivery ids whose RPC attempt may have landed, with when it was made. Persisted by the caller: a restart must not forget. */
export type Attempted = { read(): Record<string, number>; write(all: Record<string, number>): void };

export type FreshWakeDeps = {
	/** The docs/steward-wake-prompt.md template, read fresh. Empty: nothing can be rendered, and the wake goes by webhook. */
	template: () => string;
	/** The Steward thread when the send names none (the generation snapshot's thread is preferred). */
	steward: () => string | undefined;
	send: (threadId: string, text: string, seed: string) => Promise<WakeSend>;
	/** Whether the message of this delivery id is in the thread now: T3's own record. */
	landed: (threadId: string, deliveryId: string) => "yes" | "no" | "unknown";
	attempted: Attempted;
	now?: () => number;
	log?: (event: string, data?: Record<string, unknown>) => void;
};

const unconfirmed = (error: string): WakeResult => ({ ok: false, error });

/** The webhook transport, plus the ability to start a wake fresh when the relay asks. */
export function freshWake(transport: WakeTransport, d: FreshWakeDeps): WakeTransport {
	// Object.assign below replaces `send` on this very object (it keeps `ready`, `target` and `prepare`), so the webhook's own is captured first.
	const web = { send: transport.send.bind(transport) };
	const now = d.now ?? Date.now;
	const mark = (id: string, at: number) => {
		const all = Object.fromEntries(Object.entries(d.attempted.read()).filter(([, t]) => at - t < KEEP_MS));
		d.attempted.write({ ...all, [id]: at });
	};
	/** The answer for a delivery id with an unanswered RPC attempt, once T3's record says what became of it; undefined when it is gone and this attempt starts over. */
	const settled = (id: string, thread: string | undefined): WakeResult | undefined => {
		const unsure = unconfirmed("an earlier fresh send of this wake is unconfirmed");
		if (!thread) return unsure;
		const seen = d.landed(thread, id);
		if (seen === "yes") {
			d.log?.("wake-fresh-landed", { deliveryId: id });
			return { ok: true };
		}
		if (seen === "unknown" || now() - (d.attempted.read()[id] ?? 0) < LANDING_GRACE_MS) return unsure;
		return undefined;
	};
	/** One fresh send over RPC, and what its outcome allows: a webhook fallback only when nothing dispatched or T3 refused, and nothing earlier may have landed. */
	const viaRpc = async (
		a: { id: string; message: string; thread: string | undefined; again: boolean },
		web: () => Promise<WakeResult>,
	): Promise<WakeResult> => {
		const template = d.template();
		if (!a.thread || !template) {
			d.log?.("wake-fresh-fallback", { deliveryId: a.id, reason: a.thread ? "no wake template" : "no Steward thread" });
			return web();
		}
		const res = await d.send(a.thread, renderWakePrompt(template, { message: a.message, deliveryId: a.id }), a.id);
		if (res.outcome === "sent") return { ok: true };
		if (res.outcome === "unknown") {
			mark(a.id, now());
			return unconfirmed("fresh send not confirmed");
		}
		if (a.again) return unconfirmed("a fresh send of this wake was not accepted; it is retried the same way");
		d.log?.("wake-fresh-fallback", { deliveryId: a.id, reason: `the fresh send was ${res.outcome}` });
		return web();
	};
	return Object.assign(transport, {
		fresh: true,
		send: async (deliveryId: string, message: string, opts?: WakeSendOptions): Promise<WakeResult> => {
			const thread = opts?.thread ?? d.steward();
			const { freshContext, thread: _thread, ...plain } = opts ?? {};
			const byWebhook = () => web.send(deliveryId, message, Object.keys(plain).length ? plain : undefined);
			const again = d.attempted.read()[deliveryId] !== undefined;
			const answer = again ? settled(deliveryId, thread) : undefined;
			if (answer) return answer;
			return freshContext ? viaRpc({ id: deliveryId, message, thread, again }, byWebhook) : byWebhook();
		},
	});
}
