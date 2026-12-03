/**
 * A wake that starts on a fresh context (#151). T3's scheduled-task webhook cannot take `freshContext` per POST (only the task's own
 * `freshSession` mode, fixed for every run), so a fresh wake goes over RPC as one dispatch command with `freshContext: true` (ping.ts
 * `createRpcWakeSend`), carrying the same text the webhook's task prompt would have made of it (docs/steward-wake-prompt.md, filled in).
 * Everything else, and any fresh wake that was certainly not sent, goes through the webhook as before, so a refused RPC costs the fresh start and
 * never the wake. A fresh send whose outcome is unknown is NOT repeated through the webhook (the same delivery id would reach the Steward twice):
 * it fails, and the relay's retry sends the same ids again, which T3 drops if the first one landed.
 */
import type { WakeSendOptions, WakeTransport } from "../../core/delivery/deliver.ts";
import { NOT_SENT, type PingResult } from "./ping.ts";

/** Pure: the wake prompt the task would run, from its template. */
export const renderWakePrompt = (template: string, message: string, deliveryId: string): string =>
	template.split("{{body.message}}").join(message).split("{{body.deliveryId}}").join(deliveryId);

export type FreshWakeDeps = {
	/** The docs/steward-wake-prompt.md template, read fresh. Empty: nothing can be rendered, and the wake goes by webhook. */
	template: () => string;
	/** The Steward thread when the send names none (the generation snapshot's thread is preferred). */
	steward: () => string | undefined;
	send: (threadId: string, text: string, seed: string) => Promise<PingResult>;
	log?: (event: string, data?: Record<string, unknown>) => void;
};

/** The webhook transport, plus the ability to start a wake fresh when the relay asks. */
export function freshWake(transport: WakeTransport, d: FreshWakeDeps): WakeTransport {
	// Object.assign below replaces `send` on this very object (it keeps `ready`, `target` and `prepare`), so the webhook's own is captured first.
	const inner = { send: transport.send.bind(transport) };
	return Object.assign(transport, {
		fresh: true,
		send: async (deliveryId: string, message: string, opts?: WakeSendOptions) => {
			if (!opts?.freshContext) return inner.send(deliveryId, message, opts);
			const thread = opts.thread ?? d.steward();
			const template = d.template();
			const { freshContext: _fresh, ...plain } = opts;
			if (!thread || !template) {
				d.log?.("wake-fresh-fallback", { deliveryId, reason: thread ? "no wake template" : "no Steward thread" });
				return inner.send(deliveryId, message, plain);
			}
			const res = await d.send(thread, renderWakePrompt(template, message, deliveryId), deliveryId);
			if (res.ok) return { ok: true };
			if (res.detail.startsWith(NOT_SENT)) {
				d.log?.("wake-fresh-fallback", { deliveryId, reason: "the fresh send was refused" });
				return inner.send(deliveryId, message, plain);
			}
			return { ok: false, error: "fresh send not confirmed" };
		},
	});
}
