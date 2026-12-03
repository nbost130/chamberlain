/** The events of the fresh-context wakes (#151, src/core/steward/fresh-context.ts), kept beside the main registry so it stays under its size cap. */
import { type EventSpec, e } from "./registry-spec.ts";

export const FRESH_EVENTS = {
	/** A wake went with `freshContext`: the policy, why, and the context size read (when it was). */
	"wake-fresh": e("info"),
	/** The policy asked for a fresh start and this wake went without one, or the policy declined it. */
	"wake-fresh-skipped": e("info"),
	/** A fresh send that was certainly not sent went through the webhook as an ordinary wake. */
	"wake-fresh-fallback": e("warn"),
	/** A send sent nothing and settled nothing (a transport waiting on the backend's own record): the attempt was given back, the row waits. */
	"deliver-waiting": e("info"),
	/** A wake at its attempt limit that no send was ever started for got its attempt back instead of being dead-lettered. */
	"deliver-attempt-refunded": e("info"),
	/** A wake whose send never began, three attempts in a row (a crash, or a transport that threw first): dead-lettered as a poison wake, with no send behind it. */
	"deliver-poison": e("error"),
	/** An unanswered fresh send was found in the thread: the wake landed, and is delivered without a second send. */
	"wake-fresh-landed": e("info"),
	/** `freshContext` is none of every-wake, threshold, off: the default (off) is used. */
	"fresh-context-unknown-policy": e("warn"),
} satisfies Record<string, EventSpec>;
