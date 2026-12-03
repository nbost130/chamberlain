/**
 * The Steward's wake transport when the fresh lane is on (#151). T3's scheduled-task webhook cannot take `freshContext` per POST, so a fresh wake
 * goes over RPC as one immutable `message.dispatch` command (ping.ts `createRpcCommandSend`), and everything else still goes through the webhook,
 * which is the transport as it always was.
 *
 * This is NOT a decorator that decides anything: the relay's fresh lane (src/core/delivery/relay-fresh-lane.ts) chooses, mints and records, and this
 * only does what it is asked. `render` is called once when a command is minted (the wake template, filled in as T3's own render would), so the text a
 * command carries is frozen; `send` with a `command` option is one dispatch, and without one the webhook POST. While `freshContext` is off and no
 * command is unanswered the adapter does not use this at all: the Steward's wake is the bare webhook (index.ts).
 */
import type { WakeResult, WakeSendOptions, WakeTransport } from "../../core/delivery/deliver.ts";
import type { CommandAnswer } from "./ping.ts";
import { renderWakePrompt } from "./wake-render.ts";

export type CommandWakeDeps = {
	/** The docs/steward-wake-prompt.md template, read fresh. Empty: nothing can be rendered, and the wake goes by webhook. */
	template: () => string;
	/** Whether an operate token is on hand: without one no command can be sent, so none is minted. */
	canSend: () => boolean;
	send: (c: { seed: string; threadId: string; text: string }) => Promise<CommandAnswer>;
};

const resultOf = (a: CommandAnswer): WakeResult =>
	a.kind === "accepted"
		? { ok: true }
		: a.kind === "rejected"
			? { ok: false, rejected: true, error: "T3's receipt says this command was rejected" }
			: { ok: false, error: a.detail };

/** The webhook transport, plus the ability to render and send a fresh wake command when the relay asks. */
export function commandWake(transport: WakeTransport, d: CommandWakeDeps): WakeTransport {
	// Object.assign below replaces `send` on this very object (it keeps `ready`, `target` and `prepare`), so the webhook's own is captured first.
	const web = transport.send.bind(transport);
	return Object.assign(transport, {
		fresh: true,
		render: (message: string, deliveryId: string): string | undefined => {
			const template = d.template();
			return template && d.canSend() ? renderWakePrompt(template, { message, deliveryId }) : undefined;
		},
		send: async (deliveryId: string, message: string, opts?: WakeSendOptions): Promise<WakeResult> => {
			const { freshContext: _fresh, thread, command, ...plain } = opts ?? {};
			if (!command) return web(deliveryId, message, Object.keys(plain).length ? plain : undefined);
			if (!thread) return { ok: false, error: "a fresh command needs the Steward's thread" };
			return resultOf(await d.send({ seed: command.seed, threadId: thread, text: message }));
		},
	});
}
