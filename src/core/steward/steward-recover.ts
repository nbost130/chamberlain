/**
 * Daemon recovery (§2.7): after takeRelayLock and startup(), before modules/engine:
 * seed, clear attempt_gen, adopt, finish mirrors, evidence + transfer, log steward-recovered.
 */
import type { Log } from "../log.ts";
import type { Store } from "../store/store.ts";
import { adoptionCandidates, adoptPass } from "./steward-adopt.ts";
import { finishMirrors } from "./steward-commit.ts";
import { type EvidenceCandidate, type EvidenceFinder, evidenceCandidates, evidencePass } from "./steward-evidence.ts";
import { seedGen1 } from "./steward-gens.ts";
import { checkSwitchNotice } from "./steward-notice.ts";
import { transferPass } from "./steward-transfer.ts";

export type RecoverDeps = {
	store: Store;
	conf: string;
	log: Log;
	findReceipt: EvidenceFinder;
	now?: number;
	/** How long before a switch an unreceipted wake may have landed and still be replayed (`stewardTransferMaxAgeMs`). */
	transferMaxAgeMs?: number;
	alarm?: (key: string, title: string, summary: string) => void;
};

export type RecoverCounts = {
	seeded: boolean;
	adopted: number;
	unrecoverable: number;
	receipts: number;
	transfersHeld: number;
	mirrors: number;
};

/** Startup searches every T3 thread, including for newly adopted rows that the evidence pass may revisit. */
function* recoveryReceiptCandidates(store: Store): Iterable<EvidenceCandidate> {
	for (const c of evidenceCandidates(store)) yield { ...c, threads: undefined };
	for (const c of adoptionCandidates(store)) {
		yield c;
		const finishedAt = store.wakes.byId(c.outboxId)?.finishedAt;
		if (finishedAt !== undefined && finishedAt !== c.landedAt) yield { ...c, landedAt: finishedAt };
	}
}

/** One recovery pass. Safe to re-run (adoption and transfer are idempotent). */
export function recoverSteward(d: RecoverDeps): RecoverCounts {
	const now = d.now ?? Date.now();
	const seeded = seedGen1(d.store, d.conf, now) !== undefined && d.store.steward.maxGen() >= 1;
	d.store.tx(() => d.store.steward.clearAllAttemptGens());
	const adopt = adoptPass(d.store, d.findReceipt, now);
	const mirrors = finishMirrors(d.store, d.conf);
	const receipts = evidencePass(d.store, d.findReceipt, { now });
	const xfer = transferPass(d.store, now, d.transferMaxAgeMs);
	if (d.alarm) checkSwitchNotice(d.store, d.alarm, now);
	const counts: RecoverCounts = {
		seeded,
		adopted: adopt.adopted,
		unrecoverable: adopt.unrecoverable,
		receipts: receipts + adopt.receipted,
		transfersHeld: xfer.held + adopt.transferItems,
		mirrors,
	};
	d.log("steward-recovered", { ...counts, historical: adopt.historical, notice: adopt.notice });
	if (xfer.expired) d.log("steward-transfer-expired", { expired: xfer.expired });
	if (adopt.unrecoverable || adopt.historical)
		d.log("steward-adopted", {
			unrecoverable: adopt.unrecoverable,
			historical: adopt.historical,
			adopted: adopt.adopted,
		});
	return counts;
}

/** One recovery pass with its receipts looked up in one batch. A failed lookup leaves them unseen and lets startup finish. */
export async function recoverStewardWithFinder(
	deps: Omit<RecoverDeps, "findReceipt">,
	prefetch: (candidates: EvidenceCandidate[]) => Promise<EvidenceFinder>,
): Promise<void> {
	const candidates = [...recoveryReceiptCandidates(deps.store)];
	let find: EvidenceFinder = () => undefined;
	try {
		find = await prefetch(candidates);
	} catch {
		// The failure may include a database path or child output. Record the event without that detail.
		deps.log("steward-pass-error", { error: "startup receipt lookup failed" });
	}
	recoverSteward({ ...deps, findReceipt: (candidate) => find({ ...candidate, threads: undefined }) });
}
