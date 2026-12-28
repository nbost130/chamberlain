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
	 * Nothing was sent by this call and nothing is settled by it (a transport that is waiting on the backend's own record): the attempt is
	 * given back, never counted toward the dead letter, and the row is tried again after `retryAfterMs` (default 30 seconds).
	 */
	unsent?: true;
	/**
	 * Beside `unsent`: a request WAS made and the receiver did not take it (it refused the connection, or answered that it refused the wake). What rode
	 * in it is free to go again, but the attempt stays counted: a receiver that keeps refusing still dead-letters the wake at its limit.
	 */
	counted?: true;
	retryAfterMs?: number;
	/**
	 * The wake was already delivered by an EARLIER attempt, which the backend's own record shows, and this call sent nothing. The row is
	 * delivered; what rode in THIS attempt's text (the rights, held news) was not sent and is not recorded as delivered.
	 */
	settled?: true;
	/** T3 PROVED the command of this send was rejected and never will be: its receipt says so (the fresh lane only; src/core/delivery/relay-fresh-lane.ts). Nothing else is proof. */
	rejected?: true;
};
/** What the relay may ask of one send besides the text (see `WakeTransport.send`). */
export type WakeSendOptions = {
	target?: string;
	freshContext?: boolean;
	thread?: string;
	/** The fresh lane's send: ONE immutable command, whose T3 ids the transport derives from `seed`. The same seed is the same command, so a repeat is a receipt lookup. */
	command?: { seed: string };
};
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
	 * Whether a send of this wake was ever really started: false when the transport knows none was, undefined when it cannot say. A wake is
	 * never dead-lettered while this is false: its attempt budget is given back instead.
	 */
	attempted?: (deliveryId: string) => boolean | undefined;
	/** True when `send` honours `freshContext` and `command`. Absent: the relay never asks, and the wake continues the session as before. */
	fresh?: boolean;
	/**
	 * The text a fresh command carries for a wake text, rendered as the thread receives it (the wake template filled in); undefined when none can be made
	 * (no template, no operate token), and the wake goes by the webhook. Called ONCE, when the command is minted: the text is then frozen. Absent: the text as it is.
	 */
	render?: (message: string, deliveryId: string) => string | undefined;
};
/** A wake ready to enter the outbox: the text, its one delivery id and what it is about. */
export type WakeDraft = { message: string; deliveryId: string; meta?: WakeMeta };

/** The T3 command seed of a wake's command: the delivery id itself for the first (the id the receipts and the meter read), then `<id>\0<seq>`. Both derive T3's ids from it. */
export const commandSeed = (deliveryId: string, seq: number): string =>
	seq === 1 ? deliveryId : `${deliveryId}\0${seq}`;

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
	 * A wake split into parts is returned as a list: every part commits with the decision.
	 */
	function commit(decide: () => WakeDraft | readonly WakeDraft[] | undefined): Committed {
		const out = store.tx(() => {
			const decided = decide();
			const wakes = decided === undefined ? [] : [decided].flat();
			if (!wakes.length) return [];
			// A kill here leaves neither the decision nor the wake: they are one transaction.
			crashPoint("notified");
			return wakes.map(write);
		});
		for (const written of out) announce(written);
		return out.find((w) => w.kind !== "known")?.kind ?? out[0]?.kind ?? "none";
	}
	type Written = { kind: Exclude<Committed, "none">; draft: WakeDraft };
	/** Writes one wake's row, inside `commit`'s transaction. */
	function write(wake: WakeDraft): Written {
		if (d.dry) return { kind: "dry", draft: wake };
		const row = {
			deliveryId: wake.deliveryId,
			message: wake.message,
			queuedAt: d.now?.() ?? Date.now(),
			...wake.meta,
		};
		const held = holdable(wake.meta) || wake.meta?.parked;
		return { kind: (held ? store.wakes.hold(row) : store.wakes.enqueue(row)) ? "queued" : "known", draft: wake };
	}
	/** Logs one written wake, after its transaction committed. */
	function announce({ kind, draft }: Written): void {
		const { deliveryId, message, meta } = draft;
		if (kind === "dry") d.log("dry", { deliveryId, message });
		else if (kind === "known") d.log("deliver-already-queued", { deliveryId });
		else {
			crashPoint("enqueued");
			// A card held for the principal is logged by the engine (`active-hold-held`) and has nothing for the relay to look at yet.
			if (!meta?.parked) {
				d.log(holdable(meta) ? "deliver-held" : "deliver-queued", { deliveryId });
				d.queued?.();
			}
		}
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
