/** The events of the fresh-context wakes (#151, src/core/steward/fresh-context.ts and src/core/delivery/relay-fresh-lane.ts), kept beside the main registry so it stays under its size cap. */
import { type EventSpec, e } from "./registry-spec.ts";

export const FRESH_EVENTS = {
	/** A wake went with `freshContext`: the policy, why, and the context size read (when it was). */
	"wake-fresh": e("info"),
	/** The policy asked for a fresh start and this wake went without one, or the policy declined it. */
	"wake-fresh-skipped": e("info"),
	/** A send sent nothing and settled nothing (a transport waiting on the backend's own record): the attempt was given back, the row waits. */
	"deliver-waiting": e("info"),
	/** A fresh send that was certainly not sent went through the webhook as an ordinary wake (the freshContext-off path's transport, fresh-wake.ts). */
	"wake-fresh-fallback": e("warn"),
	/** A wake at its attempt limit that no send was ever started for got its attempt back instead of being dead-lettered. */
	"deliver-attempt-refunded": e("info"),
	/** An unanswered fresh send was found in the thread: the wake landed, and is delivered without a second send. */
	"wake-fresh-landed": e("info"),
	/** A fresh command was minted for a wake: its sequence number and how many news items it claims. */
	"wake-command-minted": e("info"),
	/** A command could not be minted (its news changed under it): nothing was written, the wake tries again. */
	"wake-command-mint-failed": e("warn"),
	/** T3 accepted a command (a first delivery or a replay): the wake is delivered and its news bound in one commit. */
	"wake-command-landed": e("info"),
	/** T3's receipt proves a command never landed: its news is released, and the wake gets a new command or is dead-lettered. */
	"wake-command-rejected": e("warn"),
	/** T3 did not answer a command (a timeout, a lost reply, a refusal without a receipt): the attempt was given back and the wake backs off. */
	"wake-command-failed": e("warn"),
	/** A wake has a command T3 has not answered and its transport cannot send commands: it waits, never by the webhook. */
	"wake-fresh-hold": e("warn"),
	/** `freshContext` is off but a command is unanswered: the lane only finishes it. */
	"fresh-draining": e("warn"),
	/** Wakes an earlier build sent over RPC were dead-lettered instead of risking a second delivery by the webhook. */
	"wake-legacy-fenced": e("warn"),
	/** `freshContext` is none of every-wake, threshold, off: the default (off) is used. */
	"fresh-context-unknown-policy": e("warn"),
} satisfies Record<string, EventSpec>;
