/**
 * Adoption of pre-upgrade Steward delivered rows (B3): runs at every daemon start under the relay lock.
 * Exact pre-v2 membership (steward.adopt.historical_ids, set only on ≤14→16 upgrade) → adopted-historical, no transfer.
 * All other unledgered delivered rows: empty → unrecoverable; no receipt → gen 0 transfer; receipt → gen 0 + receipt.
 * Absent historical_ids → no historical path (schema-15+ databases keep normal v2 checks).
 */
import { crashPoint } from "../crash.ts";
import type { Store } from "../store/store.ts";
import { countingReceipt } from "./steward-discharge.ts";
import type { EvidenceCandidate, EvidenceFinder } from "./steward-evidence.ts";
import { holdTransferItem, transferItemId } from "./steward-transfer.ts";
import { exceedsEncodedCap, HISTORICAL_ADOPT_IDS_KEY } from "./steward-types.ts";

export type AdoptResult = {
	adopted: number;
	historical: number;
	receipted: number;
	unrecoverable: number;
	transferItems: number;
	notice: boolean;
};

const HISTORICAL_NOTICE_ID = "adopt-historical-notice";

/** Exact pre-v2 delivered id set from migration 16. Absent or malformed → empty (never invent membership). */
export function historicalAdoptIds(store: Store): ReadonlySet<number> {
	const raw = store.state.get<unknown>(HISTORICAL_ADOPT_IDS_KEY);
	if (!Array.isArray(raw)) return new Set();
	return new Set(raw.filter((id): id is number => typeof id === "number" && Number.isFinite(id)));
}

/** Ensure a standing transfer from gen 0 to the current generation exists. */
function ensureGen0Transfer(store: Store, now: number): void {
	const toGen = store.steward.maxGen();
	if (toGen < 1) return;
	if (store.steward.transfer(0)) return;
	store.tx(() => {
		store.steward.insertTransfer({
			fromGen: 0,
			toGen,
			receiptHw: store.steward.maxReceiptId(),
			noticeId: `adopt-notice:g0→g${toGen}`,
			openedAt: now,
		});
	});
}

/** Drop gen-0 transfer item(s) + held wake(s) for a remediated historical row. */
function dropGen0Transfer(store: Store, outboxId: number): void {
	const existing = store.steward.transferItemsForOrig(0, outboxId);
	if (!existing.length) {
		store.steward.dropTransferItem(transferItemId(outboxId, 0));
		return;
	}
	for (const item of existing) store.steward.dropTransferItem(item.itemId);
}

/** One short Steward notice with counts (optional, under the encoded size bound). Idempotent. */
function maybeHistoricalNotice(store: Store, historical: number, now: number): boolean {
	if (historical <= 0) return false;
	if (store.wakes.known(HISTORICAL_NOTICE_ID)) return false;
	const message = `Adopted ${historical} historical wakes, none replayed.`;
	if (exceedsEncodedCap(message, HISTORICAL_NOTICE_ID)) return false;
	store.tx(() => {
		store.wakes.enqueue({
			deliveryId: HISTORICAL_NOTICE_ID,
			message,
			queuedAt: now,
			kind: "adopt_notice",
		});
		const row = store.wakes.find(HISTORICAL_NOTICE_ID);
		if (row && store.steward.maxGen() >= 1) {
			store.steward.insertLedger({ outboxId: row.id, gen: store.steward.maxGen(), origin: "live" });
		}
	});
	return true;
}

/**
 * Remedi ate gen-0 adopted/unrecoverable rows that are in the exact historical id set
 * (e.g. a crash between a wrong ledger write and a later restart). Membership only — never an id interval.
 */
function remediateHistorical(store: Store, ids: ReadonlySet<number>, result: AdoptResult): void {
	for (const outboxId of ids) {
		const led = store.steward.ledger(outboxId);
		if (!led) continue;
		if (led.gen !== 0 || led.origin === "adopted-historical") continue;
		if (led.origin !== "adopted" && led.origin !== "unrecoverable") continue;
		store.tx(() => {
			store.steward.setLedgerOrigin(outboxId, "adopted-historical");
			dropGen0Transfer(store, outboxId);
			crashPoint("adopted");
		});
		result.historical++;
		result.adopted++;
	}
}

function* adoptionRows(store: Store) {
	for (const raw of store.steward.deliveredStewardWithoutLedger()) {
		yield {
			outboxId: raw.id as number,
			deliveryId: raw.delivery_id as string,
			message: (raw.message as string) ?? "",
			landedAt: raw.created_at as number,
		};
	}
}

/** Candidates that need T3 evidence before startup adoption can classify them. */
export function* adoptionCandidates(store: Store): Iterable<EvidenceCandidate> {
	const ids = historicalAdoptIds(store);
	for (const { outboxId, deliveryId, message, landedAt } of adoptionRows(store)) {
		if (!ids.has(outboxId) && message.trim()) yield { outboxId, deliveryId, landedAt };
	}
}

/** Adopt every delivered Steward row that has no ledger entry. Idempotent. */
export function adoptPass(store: Store, find: EvidenceFinder, now = Date.now()): AdoptResult {
	const result: AdoptResult = {
		adopted: 0,
		historical: 0,
		receipted: 0,
		unrecoverable: 0,
		transferItems: 0,
		notice: false,
	};
	const ids = historicalAdoptIds(store);
	remediateHistorical(store, ids, result);

	for (const { outboxId, deliveryId, message, landedAt } of adoptionRows(store)) {
		if (ids.has(outboxId)) {
			store.tx(() => {
				store.steward.insertLedger({ outboxId, gen: 0, origin: "adopted-historical" });
				crashPoint("adopted");
			});
			result.historical++;
			result.adopted++;
			continue;
		}
		adoptOne(store, find, { outboxId, deliveryId, message, createdAt: landedAt, now, result });
	}

	result.notice = maybeHistoricalNotice(store, result.historical, now);
	return result;
}

function adoptOne(
	store: Store,
	find: EvidenceFinder,
	o: {
		outboxId: number;
		deliveryId: string;
		message: string;
		createdAt: number;
		now: number;
		result: AdoptResult;
	},
): void {
	const { outboxId, deliveryId, message, createdAt, now, result } = o;
	if (!message.trim()) {
		store.tx(() => {
			store.steward.insertLedger({ outboxId, gen: 0, origin: "unrecoverable" });
			crashPoint("adopted");
		});
		result.unrecoverable++;
		result.adopted++;
		return;
	}
	const hit = find({ outboxId, deliveryId, landedAt: createdAt });
	store.tx(() => {
		store.steward.insertLedger({ outboxId, gen: 0, origin: "adopted" });
		if (hit) {
			store.steward.insertReceipt({
				outboxId,
				kind: "t3-run",
				runId: hit.runId,
				thread: hit.thread,
				recordedAt: hit.recordedAt,
			});
			result.receipted++;
		}
		crashPoint("adopted");
	});
	result.adopted++;
	// A receipt that does not count (its run completed after the standing gen-0 transfer opened) leaves the wake to be replayed.
	if (!hit || !countingReceipt(store, outboxId)) {
		ensureGen0Transfer(store, now);
		const id = holdTransferItem(store, { fromGen: 0, origOutboxId: outboxId, adoption: true }, now);
		if (id) result.transferItems++;
	}
}
