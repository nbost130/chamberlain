/**
 * Evidence pass: record receipts for undischarged Steward deliveries from a T3 projection finder.
 * A digest's receipt covers its envelope (membership propagates discharge).
 */
import { crashPoint } from "../crash.ts";
import type { Store } from "../store/store.ts";
import type { OutboxRow } from "../store/store-wakes.ts";
import { isDischarged } from "./steward-discharge.ts";
import { isSettledOrigin, type ReceiptHit } from "./steward-types.ts";

export type EvidenceCandidate = {
	outboxId: number;
	deliveryId: string;
	/** Epoch ms. Webhook evidence is narrowed from one hour before this time. */
	landedAt: number;
	/** Missing or empty searches every thread, as needed for startup recovery. */
	threads?: string[];
};
export type EvidenceFinder = (o: EvidenceCandidate) => ReceiptHit | undefined;

function shouldScan(store: Store, row: OutboxRow, filterGen: number | undefined): boolean {
	const led = store.steward.ledger(row.id);
	if (!led || isSettledOrigin(led.origin)) return false;
	if (filterGen !== undefined && led.gen !== filterGen) return false;
	return !isDischarged(store, row.id);
}

function recordHit(store: Store, outboxId: number, hit: ReceiptHit, now: number): void {
	store.tx(() => {
		store.steward.insertReceipt({
			outboxId,
			kind: "t3-run",
			runId: hit.runId,
			thread: hit.thread,
			recordedAt: hit.recordedAt || now,
		});
		crashPoint("receipt-recorded");
	});
}

/**
 * Record receipts found for undischarged Steward delivered rows (of the given generation, or all). Each row is looked for in the thread of
 * the generation it was delivered to, so a wake the retired Steward handled just before a switch is still found after it. A row from before
 * the generations (gen 0) is looked for in the current (or given) generation's thread, as before.
 */
export function* evidenceCandidates(store: Store, gen?: number): Iterable<EvidenceCandidate> {
	const fallback = store.steward.gen(gen ?? store.steward.maxGen());
	for (const row of store.wakes.rows("delivered", null)) {
		if (!shouldScan(store, row, gen)) continue;
		const own = store.steward.gen(store.steward.ledger(row.id)?.gen ?? 0) ?? fallback;
		yield {
			outboxId: row.id,
			deliveryId: row.deliveryId,
			landedAt: row.finishedAt ?? row.createdAt,
			...(own ? { threads: [own.thread] } : {}),
		};
	}
}

export function evidencePass(store: Store, find: EvidenceFinder, o: { now?: number; gen?: number } = {}): number {
	const now = o.now ?? Date.now();
	let n = 0;
	for (const candidate of evidenceCandidates(store, o.gen)) {
		const hit = find(candidate);
		if (!hit) continue;
		recordHit(store, candidate.outboxId, hit, now);
		n++;
	}
	return n;
}
