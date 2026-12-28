import { selfArgv } from "../../core/config/config.ts";
import { runPiped } from "../../core/llm/spawn.ts";
import type { EvidenceCandidate, EvidenceFinder } from "../../core/steward/steward-evidence.ts";
import { type RecoverDeps, recoverSteward, recoveryReceiptCandidates } from "../../core/steward/steward-recover.ts";
import type { ReceiptHit } from "../../core/steward/steward-types.ts";
import { findReceipts } from "./receipts.ts";

const RECEIPT_TIMEOUT_MS = 25_000;
export const RECEIPT_WORKER_ARG = "--receipt-worker";

type ReceiptRequest = { dbPath: string; candidates: EvidenceCandidate[] };

/** The daemon's private subprocess mode. It only opens the supplied T3 database, read-only. */
export async function runReceiptWorker(): Promise<void> {
	const { dbPath, candidates }: ReceiptRequest = await Bun.stdin.json();
	console.log(JSON.stringify(findReceipts(dbPath, candidates)));
}

function candidateKey(c: EvidenceCandidate): string {
	return JSON.stringify([c.outboxId, c.deliveryId, c.landedAt, c.threads ?? []]);
}

/** Resolve from a single batch. The caller keeps Steward state writes on the daemon thread. */
export async function prefetchReceipts(
	dbPath: string,
	candidates: EvidenceCandidate[],
	runWorker = runPiped,
): Promise<EvidenceFinder> {
	if (!candidates.length) return () => undefined;
	const request: ReceiptRequest = { dbPath, candidates };
	const { code, stdout } = await runWorker(
		[...selfArgv("daemon"), RECEIPT_WORKER_ARG],
		JSON.stringify(request),
		RECEIPT_TIMEOUT_MS,
	);
	if (code !== 0) throw Error(code === null ? "T3 receipt lookup was interrupted" : "T3 receipt lookup worker failed");
	const matches: (ReceiptHit | null)[] = JSON.parse(stdout);
	const byCandidate = new Map(candidates.map((c, i) => [candidateKey(c), matches[i] ?? undefined] as const));
	return (candidate) => byCandidate.get(candidateKey(candidate));
}

/** A failed T3 lookup leaves receipts unseen and lets the rest of daemon startup finish. */
export async function recoverStewardWithReceipts(
	deps: Omit<RecoverDeps, "findReceipt">,
	dbPath: string,
	prefetch = prefetchReceipts,
): Promise<void> {
	const candidates = [...recoveryReceiptCandidates(deps.store)];
	let find: EvidenceFinder = () => undefined;
	try {
		find = await prefetch(dbPath, candidates);
	} catch {
		// The failure may include a database path or child output. Record the event without that detail.
		deps.log("steward-pass-error", { error: "startup receipt lookup failed" });
	}
	recoverSteward({ ...deps, findReceipt: (candidate) => find({ ...candidate, threads: undefined }) });
}
