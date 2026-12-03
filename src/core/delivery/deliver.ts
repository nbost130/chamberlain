/**
 * The producer side of the transactional outbox. The daemon's engine, the sweep, the page and every other producer hand a wake in here,
 * and it becomes a row in the SAME transaction as whatever made it necessary (the notification decision, the sweep's findings, the
 * page's claim and answer). Nothing here sends: only the relay (relay.ts), which runs in the daemon alone, POSTs wakes.
 *
 * A wake that can wait (HOLDABLE_KINDS in hold.ts: a turn end, the sweep, an answer, a note) is held instead, and the relay composes what is held into one
 * row when the Steward is idle. Every other wake is a pending row at once.
 */

import { setting } from "../config/layout.ts";
import { crashPoint } from "../crash.ts";
import { holdable } from "../decide/hold.ts";
import type { Store } from "../store/store.ts";
import type { WakeMeta } from "../store/store-wakes.ts";
import type { PrepareReason, PrepareResult } from "./preflight.ts";

/**
 * How one wake reaches the Steward. The adapter owns the transport (a webhook, a socket call); the relay owns everything around it.
 * `ok: true` means the receiver accepted it. Anything else, `ok: false` or a throw, is an attempt that did not deliver: it is counted all
 * the same (a timeout may well have reached the receiver), and the row is tried again after a pause until its attempts run out.
 */
export type WakeResult = {
	ok: boolean /** The transport's own status, such as an HTTP code. Logged, never interpreted. */;
	status?: number;
	error?: string;
	prepareReason?: PrepareReason;
	/**
	 * Nothing was sent by this call (a transport that could not start its send): the attempt is given back, never counted toward the dead
	 * letter, and the row is tried again after `retryAfterMs` (default 30 seconds).
	 */
	unsent?: true;
	retryAfterMs?: number;
	/**
	 * A send STARTED and ended without an answer (a timeout, a lost reply), on a transport that can ask the backend afterwards whether it landed
	 * (`settle`). The row is not dead-lettered or sent again until it has: the backend's own record decides.
	 */
	unknown?: true;
};
/**
 * What the relay may ask of one send besides the text (see `WakeTransport.send`). `onStart` is called by a transport that `reports` its start,
 * just before the request itself is made: that is the moment a send of this attempt has started, which the relay records.
 */
export type WakeSendOptions = {
	target?: string;
	freshContext?: boolean;
	thread?: string;
	onStart?: () => void;
};

/** What the backend's own record says became of a send that ended without an answer. */
export type SettleVerdict = "landed" | "gone" | "wait" | "unknown";
export type WakeTransport = {
	/** Is there a place to send to right now? Read fresh on every call. False means nothing is attempted: rows wait (the `wake-not-ready` alarm says why) and no attempt is used. */
	ready: () => boolean;
	/** Capture the destination before async preparation, including transports without a Steward generation. */
	target?: () => string | undefined;
	/** Async capability/configuration preflight. Failure retains work without spending a delivery attempt. */
	prepare?: (threadId?: string, target?: string, deliveryId?: string) => Promise<PrepareResult>;
	/**
	 * One attempt, with its own deadline. Optional `target` pins the URL to the send's generation snapshot (B1). `freshContext` asks the
	 * backend to start this wake on a new session, without the thread's earlier conversation; only a transport that says `fresh` is asked,
	 * and `thread` is the Steward thread of the send's generation snapshot, when there is one.
	 */
	send: (deliveryId: string, message: string, opts?: WakeSendOptions) => Promise<WakeResult>;
	/**
	 * True when this transport reports the start of each send (`opts.onStart`, just before its request) and settles an answerless one: the relay
	 * then keeps the delivery ledger for the wake (relay-ledger.ts). Read fresh on every send. Absent or false (a plain transport, or a decorated
	 * one while its feature is off): the relay counts an attempt before the POST and nothing more, exactly as it always did.
	 */
	reports?: () => boolean;
	/**
	 * Asked of a wake whose send started and ended without an answer (or was cut short by a crash), before it is sent again or dead-lettered:
	 * `landed` (it is delivered), `gone` (it is not there: the attempt failed), `wait` (not yet), `unknown` (cannot be told). Undefined: this
	 * transport cannot say, and the attempt counts as failed.
	 */
	settle?: (deliveryId: string) => Promise<SettleVerdict | undefined>;
	/** True when `send` honours `freshContext`. Absent: the relay never asks, and the wake continues the session as before. */
	fresh?: boolean;
};
/** A wake ready to enter the outbox: the text, its one delivery id and what it is about. */
export type WakeDraft = { message: string; deliveryId: string; meta?: WakeMeta };

/** How many attempts one row gets before it is dead-lettered (CHAMBERLAIN_MAX_ATTEMPTS overrides it). */
export const MAX_ATTEMPTS = 3;
/**
 * `maxAttempts`: CHAMBERLAIN_MAX_ATTEMPTS if it is a positive whole number, else (for the process environment) config.json's, else the default.
 * A caller that passes its own environment gets only that.
 */
export function maxAttemptsFromEnv(env: Record<string, string | undefined> = process.env): number {
	const n = Number(env.CHAMBERLAIN_MAX_ATTEMPTS);
	if (Number.isInteger(n) && n >= 1) return n;
	return (env === process.env ? setting("maxAttempts") : undefined) ?? MAX_ATTEMPTS;
}
/** A wake still undelivered after this long raises the `wake-stale` alarm. An alarm, never a deadline: only delivery or a cancel ends a row. */
export const STALE_AFTER_MS = 24 * 3600_000;
/** A delivered or cancelled row is kept this long after it finished (maintain.ts prunes it), unless an unresolved claim still names it. */
export const DELIVERED_KEEP_MS = 30 * 24 * 3600_000;

/**
 * The wake as the transport sends it: its text, and as its last line the delivery id the webhook also receives. The webhook cannot
 * de-duplicate, so the Steward has to: a wake whose delivery id it has already handled is a repeat. The id is frozen with the row, so every
 * POST of it reads the same.
 */
export const DELIVERY_ID_LINE = (deliveryId: string) =>
	`delivery id: ${deliveryId} (the same id again is a repeat: do not act on it twice)`;
/**
 * The wake text the transport actually POSTs: stored body plus the delivery-id trailer.
 * Cap checks (compose, quarantine, retry, send gate) measure this string — never the unframed body alone.
 */
export function finalSendMessage(message: string, deliveryId: string): string {
	return message.includes(DELIVERY_ID_LINE(deliveryId)) ? message : `${message}\n${DELIVERY_ID_LINE(deliveryId)}`;
}

/** What `commit` did: nothing to send, written (a pending row or a held item), already known (any row or held item under this id), or a dry run. */
export type Committed = "none" | "queued" | "known" | "dry";

export type OutboxDeps = {
	store: Store;
	log: (event: string, data?: Record<string, unknown>) => void;
	/** Records the decision and logs the wake, and writes no row. */
	dry?: boolean;
	now?: () => number;
	/** Runs after a row is written, so a relay in the same process can look at once. */
	queued?: () => void;
};

export function createOutbox(d: OutboxDeps) {
	const { store } = d;
	/**
	 * The one way a wake enters the outbox. `decide` runs inside the transaction that writes the wake's row: it records whatever made the
	 * wake necessary and returns the wake, or nothing. Both commit together or neither does, so a notification is never recorded as sent
	 * without its wake. An id that is already known (pending, held, delivered, dead-lettered or cancelled) writes nothing more.
	 */
	function commit(decide: () => WakeDraft | undefined): Committed {
		const out = store.tx((): { kind: "none" } | { kind: Exclude<Committed, "none">; wake: WakeDraft } => {
			const wake = decide();
			if (!wake) return { kind: "none" };
			// A kill here leaves neither the decision nor the wake: they are one transaction.
			crashPoint("notified");
			if (d.dry) return { kind: "dry", wake };
			const row = {
				deliveryId: wake.deliveryId,
				message: wake.message,
				queuedAt: d.now?.() ?? Date.now(),
				...wake.meta,
			};
			return {
				kind: (holdable(wake.meta) || wake.meta?.parked ? store.wakes.hold(row) : store.wakes.enqueue(row))
					? "queued"
					: "known",
				wake,
			};
		});
		if (out.kind === "none") return "none";
		const { deliveryId, message, meta } = out.wake;
		if (out.kind === "dry") d.log("dry", { deliveryId, message });
		else if (out.kind === "known") d.log("deliver-already-queued", { deliveryId });
		else {
			crashPoint("enqueued");
			// A card held for the principal is logged by the engine (`active-hold-held`) and has nothing for the relay to look at yet.
			if (!meta?.parked) {
				d.log(holdable(meta) ? "deliver-held" : "deliver-queued", { deliveryId });
				d.queued?.();
			}
		}
		return out.kind;
	}
	/** A wake with nothing else to record. `alongside` returning false means the decision was already taken elsewhere: nothing is written. */
	const deliver = (
		message: string,
		deliveryId: string,
		meta?: WakeMeta,
		alongside?: () => boolean | undefined,
	): Committed =>
		commit(() => (alongside?.() === false ? undefined : { message, deliveryId, ...(meta ? { meta } : {}) }));
	return { commit, deliver };
}
export type Outbox = ReturnType<typeof createOutbox>;
