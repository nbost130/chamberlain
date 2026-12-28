/**
 * Discharge: one counting-receipt predicate for transfer, retention and status.
 * Each envelope uses its own ledger generation's retirement cutoff (B2/B3).
 */

import type { Store } from "../store/store.ts";
import type { TransferItem } from "./steward-types.ts";

/**
 * True when `outboxId` has a receipt that still counts for its own ledger generation.
 * A receipt on generation F counts when F has no transfer yet, when `receipt.id ≤ transfer(F).receipt_hw` (recorded before the switch), or
 * when it is a T3 run receipt whose run completed at least RECEIPT_CLOCK_MARGIN_MS before the transfer opened: that Steward handled the
 * wake before it was retired, however late the daemon found the proof. The run's time is T3's and the opening is the daemon's, so the margin
 * absorbs clock disagreement between them. A run that completed after the switch (a retired Steward still working) never counts, so the new
 * Steward still gets the wake.
 * Unledgered rows never count as discharged via their own receipt (retention must not erase them).
 * The same predicate, with expiry, is used by pruneWakes in sqlite-wakes-prune.ts (retention).
 */
export function countingReceipt(store: Store, outboxId: number): boolean {
	const r = store.steward.receiptFor(outboxId);
	if (!r) return false;
	const led = store.steward.ledger(outboxId);
	if (!led) return false;
	const t = store.steward.transfer(led.gen);
	return (
		t === undefined ||
		r.id <= t.receiptHw ||
		(r.kind === "t3-run" && r.recordedAt <= t.openedAt - RECEIPT_CLOCK_MARGIN_MS)
	);
}

/** How far before a switch a retired Steward's run must have completed for a late-found receipt to count. */
export const RECEIPT_CLOCK_MARGIN_MS = 60_000;

/** Maximum nesting of replay envelopes checked for discharge, including during retention. */
export const MAX_DISCHARGE_DEPTH = 3;

/** True when this outbox id needs nothing more by its own ledger row: a receipt that counts, or it expired (steward-transfer-set.ts). */
const settles = (store: Store, outboxId: number): boolean =>
	store.steward.ledger(outboxId)?.expiredAt !== undefined || countingReceipt(store, outboxId);

/** Direct transfer items created for `outboxId` in each generation (1 normally; 2+ when an oversized digest was split). */
function directTransferGroups(store: Store, outboxId: number): TransferItem[][] {
	const groups: TransferItem[][] = [];
	for (let g = 0; g <= store.steward.maxGen(); g++) {
		const byOrig = store.steward.itemsOfTransfer(g).filter((i) => i.origOutboxId === outboxId);
		if (byOrig.length) groups.push(byOrig);
	}
	return groups;
}

/**
 * True when every transfer item in a generation's group has a discharged envelope.
 * An unsplit transfer (1 item) settles the original; a split digest (2+ items) requires every part to be discharged
 * so a partial receipt on one part never settles the whole digest or drops its siblings.
 */
function groupDischarged(store: Store, group: TransferItem[], depth: number, visited: Set<number>): boolean {
	return group.every((item) => {
		const envelope = store.wakes.find(item.itemId);
		return envelope !== undefined && isDischarged(store, envelope.id, depth, visited);
	});
}

/**
 * True when this root (or orig) is discharged: a counting receipt on itself, or on any descendant transfer envelope whose own generation
 * cutoff still admits its receipt (requiring every part when an oversized digest was split); or it, or such an envelope, expired. Also when
 * the row is gone: retention deletes a Steward row only once it is discharged (or unrecoverable), so a missing row was settled. And when the
 * row is itself a transfer envelope (a replay delivered to an earlier successor) every one of whose members replays a root that is discharged:
 * the envelope carried nothing the Steward still needs.
 */
export function isDischarged(store: Store, rootOutboxId: number, depth = 0, visited = new Set<number>()): boolean {
	if (visited.has(rootOutboxId)) return false;
	const row = store.wakes.byId(rootOutboxId);
	if (!row) return true;
	if (settles(store, rootOutboxId)) return true;
	const next = new Set(visited);
	next.add(rootOutboxId);
	for (const group of directTransferGroups(store, rootOutboxId)) {
		if (groupDischarged(store, group, depth, next)) return true;
	}
	return depth < MAX_DISCHARGE_DEPTH && envelopeOfDischarged(store, row.members, depth, next);
}

/** Whether every member is a transfer item whose root is discharged (so the envelope that carried them needs no replay). */
function envelopeOfDischarged(
	store: Store,
	members: { deliveryId: string }[],
	depth: number,
	visited: Set<number>,
): boolean {
	if (!members.length) return false;
	return members.every((m) => {
		const item = store.steward.transferItem(m.deliveryId);
		return (
			item !== undefined &&
			item.rootOutboxId !== undefined &&
			isDischarged(store, item.rootOutboxId, depth + 1, visited)
		);
	});
}

/** Operator release: writes an operator receipt for one outbox id. */
export function releaseWake(store: Store, deliveryId: string, now = Date.now()): boolean {
	return store.tx(() => {
		const row = store.wakes.find(deliveryId);
		if (!row) return false;
		if (!store.steward.receiptFor(row.id)) {
			store.steward.insertReceipt({ outboxId: row.id, kind: "operator", recordedAt: now });
		}
		return true;
	});
}
