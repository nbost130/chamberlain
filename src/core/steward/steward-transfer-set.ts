/**
 * Which deliveries of a retired Steward generation a transfer still owes the new Steward, and the age cutoff on them (#212).
 * A delivery that landed too long before the switch is expired: marked settled on its ledger row (`steward_deliveries.expired_at`), so it is
 * never replayed, its transfer can close, and retention may prune it. Nothing on the outbox changes: a delivered row is immutable.
 */
import type { Store } from "../store/store.ts";
import type { OutboxRow } from "../store/store-wakes.ts";
import { isDischarged } from "./steward-discharge.ts";
import { isSettledOrigin } from "./steward-types.ts";

/** How long before a switch an unreceipted wake may have landed and still be replayed, unless `stewardTransferMaxAgeMs` says otherwise. */
export const DEFAULT_TRANSFER_MAX_AGE_MS = 48 * 3600_000;

/**
 * When the news a delivered row carries first reached a Steward. A replay envelope counts from the newest wake it replays, not from its own
 * delivery, or each switch would make the same old wakes look new again. A root always has a lower id than its envelope, so this ends.
 */
export function firstLandedAt(store: Store, row: OutboxRow): number {
	const own = row.finishedAt ?? row.createdAt;
	const roots: number[] = [];
	for (const m of row.members) {
		const item = store.steward.transferItem(m.deliveryId);
		if (!item) return own;
		const root = store.wakes.byId(item.rootOutboxId);
		if (root && root.id < row.id) roots.push(firstLandedAt(store, root));
	}
	return roots.length ? Math.max(...roots) : own;
}

/** Undischarged delivered Steward rows ledgered at `fromGen`, oldest row first; with `landedBefore`, only those whose news landed earlier. */
export function transferSet(store: Store, fromGen: number, landedBefore?: number): OutboxRow[] {
	return store.wakes.rows("delivered", null).filter((r) => {
		const led = store.steward.ledger(r.id);
		if (!led || led.gen !== fromGen || isSettledOrigin(led.origin)) return false;
		if (landedBefore !== undefined && firstLandedAt(store, r) >= landedBefore) return false;
		return !isDischarged(store, r.id);
	});
}

/** Expire the wakes of `fromGen` whose news landed before `landedBefore`, in one transaction. Idempotent. Returns the rows it expired. */
export function expireTransferSet(store: Store, fromGen: number, landedBefore: number, now: number): OutboxRow[] {
	return store.tx(() => {
		const rows = transferSet(store, fromGen, landedBefore);
		for (const r of rows) store.steward.expireDelivery(r.id, now);
		return rows;
	});
}
