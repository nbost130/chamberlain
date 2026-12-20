/**
 * Housekeeping on the database, using only the Store interface: forget what has outlived its use. Run at start by the
 * daemon and the page, and once a day by the daemon.
 *
 * Retention prunes ONLY terminal rows: a delivered or cancelled outbox row, a resolved item, an old event. It never touches a pending
 * or dead-lettered row, a held wake, an unresolved claim or a question still open: undelivered work stays until it is delivered or
 * explicitly cancelled. (The database refuses to delete a pending or dead-lettered row: migration 6's trigger.)
 *
 *   - Delivered and cancelled outbox rows finished more than 30 days ago, with their member bindings, unless an unresolved claim still
 *     names one of their delivery ids (the row is what stops that wake going out again).
 *   - Wake and alarm items not seen for 30 days are resolved, and resolved items older than that are deleted. The queue's
 *     own items are history and stay.
 *   - Events older than 90 days.
 *   - Confirmation challenges that expired or were consumed more than a day ago.
 *   - Idle-thread classifier dispositions classified more than 30 days ago, except those marked right or wrong (they are the next
 *     evaluation set, and stay).
 *   - Queued-run handoffs (confirmed, rejected, or still pending) updated more than 30 days ago. Aged pending is safe to
 *     drop once reconciliation has closed any row that already had a durable claim.
 */

import { DELIVERED_KEEP_MS } from "../delivery/deliver.ts";
import { NOTIFICATION_LOG } from "../items/notification.ts";
import { handoffKey } from "../store/sqlite-handoffs.ts";
import type { Store } from "../store/store.ts";
import { REPORT_KIND, REPORT_SOURCE_PREFIX } from "./reported.ts";

export const ITEM_KEEP_MS = 30 * 24 * 3600_000;
/** Reported-ledger items not re-observed for 45 days resolve automatically (covers monthly digests). */
const REPORTED_KEEP_MS = 45 * 24 * 3600_000;
/** Fresh wake commands are kept this long after their wake ended (the operator's retry window for a dead letter has its own rule: a wake that is still live keeps every command). */
const FRESH_COMMANDS_KEEP_MS = 3 * 24 * 3600_000;
export const EVENT_KEEP_MS = 90 * 24 * 3600_000;
/** An expired or consumed confirmation challenge is terminal; it is kept a day, so a replay still reads as "used" rather than "unknown". */
const CHALLENGE_KEEP_MS = 24 * 3600_000;
/** Item sources whose rows only record that something was done or raised; they age out. */
const EPHEMERAL_SOURCES = [NOTIFICATION_LOG, "alarm"] as const;

export type Maintained = {
	delivered: number;
	resolved: number;
	items: number;
	events: number;
	challenges: number;
	dispositions: number;
	handoffs: number;
	/** Fresh wake commands of wakes that ended more than three days ago, every command resolved (an unresolved one is kept: its news stays claimed). */
	commands: number;
};

/**
 * Close pending handoffs whose wake was already claimed (crash between claim and confirm on older builds).
 * Uses the durable notification-log item only — never the process-local staged set. Runs before item prune.
 */
function reconcileClaimedHandoffs(store: Store, now = Date.now()): number {
	let n = 0;
	for (const h of store.handoffs.listAllPending()) {
		const key = handoffKey(h.threadId, h.runId);
		if ((store.items.get(NOTIFICATION_LOG, key)?.notificationCount ?? 0) <= 0) continue;
		store.handoffs.put(
			h.server,
			{ threadId: h.threadId, runId: h.runId, successorId: h.successorId, disposition: "confirmed" },
			now,
		);
		n++;
	}
	return n;
}

export function maintain(store: Store, now = Date.now()): Maintained {
	return store.tx(() => {
		reconcileClaimedHandoffs(store, now);
		let resolved = 0;
		for (const source of EPHEMERAL_SOURCES) {
			for (const i of store.items.list({ source, status: ["triggered", "acknowledged"] })) {
				if (now - i.lastSeen > ITEM_KEEP_MS) {
					store.items.resolve(source, i.dedupKey, now);
					resolved++;
				}
			}
		}
		for (const i of store.items.list({ kind: REPORT_KIND, status: ["triggered", "acknowledged"] })) {
			if (i.source.startsWith(REPORT_SOURCE_PREFIX) && now - i.lastSeen > REPORTED_KEEP_MS) {
				store.items.resolve(i.source, i.dedupKey, now);
				resolved++;
			}
		}
		return {
			delivered: store.wakes.prune(now - DELIVERED_KEEP_MS),
			resolved,
			items: store.items.prune(now - ITEM_KEEP_MS),
			events: store.events.prune(new Date(now - EVENT_KEEP_MS).toISOString()),
			challenges: store.challenges.prune(now - CHALLENGE_KEEP_MS),
			dispositions: store.dispositions.prune(now - ITEM_KEEP_MS),
			handoffs: store.handoffs.prune(now - ITEM_KEEP_MS),
			commands: store.fresh.prune(now - FRESH_COMMANDS_KEEP_MS),
		};
	});
}
