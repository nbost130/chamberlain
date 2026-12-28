/**
 * Pure: parked prepare-pr runs → sweep check findings (parseCheckOutput shape).
 * dedup_key = prepare-pr:<state>; settled-mismatch = prepare-pr:settled-mismatch:<state> (`stateKey`).
 */
import type { Finding } from "../items/source.ts";
import { type AxiParkedRun, isParkedGateStatus } from "./axi-parse.ts";
import { isOneWayDoorStep, ONE_WAY_DOOR_URGENT_MS, OTHER_GATE_WAKE_MS, PREPARE_PR_REMINDER_MS } from "./thresholds.ts";

export type PreparePrLink = {
	threadId: string;
	runId: string;
	repo: string;
	startedAt: number;
	clearedAt: number | null;
};

export const SETTLED_MISMATCH = "prepare-pr:settled-mismatch:";

export type ParkedFindingKind = "one-way-urgent" | "other-gate" | null;

/** Which findings a source emits: one-way urgent only, other gates + mismatches, or all. */
export type PreparePrKindFilter = "one-way" | "other" | "all";

function resolveParkedMs(run: AxiParkedRun, nowMs: number, parkedSinceMs?: number | null): number | null {
	if (run.parkedMs != null) return run.parkedMs;
	if (parkedSinceMs != null && Number.isFinite(parkedSinceMs)) return Math.max(0, nowMs - parkedSinceMs);
	return null;
}

/**
 * Pure: parked runs need a trustworthy gate step and age (AXI parked duration or DB awaiting_agent_since).
 * Throws so the check is evaluation_error instead of silently clearing findings.
 */
function requireParkedAge(run: AxiParkedRun, nowMs: number, parkedSinceMs?: number | null): void {
	const parkedStatus = isParkedGateStatus(run.gateStatus) ? run.gateStatus : null;
	if (!parkedStatus && run.status !== "awaiting_approval") return;
	if (!run.gateStep?.trim() || !parkedStatus)
		throw Error(`prepare-pr: run ${run.runId} ${parkedStatus ?? run.status} without a complete gate step/status`);
	if (resolveParkedMs(run, nowMs, parkedSinceMs) == null)
		throw Error(`prepare-pr: run ${run.runId} ${parkedStatus} without a parked age`);
}

/** Pure: which wake class this parked run is, given thresholds and now. */
export function parkedKind(run: AxiParkedRun, nowMs: number, parkedSinceMs?: number | null): ParkedFindingKind {
	if (!isParkedGateStatus(run.gateStatus) || !run.gateStep?.trim()) return null;
	const parkedMs = resolveParkedMs(run, nowMs, parkedSinceMs);
	if (parkedMs == null) return null;
	if (isOneWayDoorStep(run.gateStep)) return parkedMs > ONE_WAY_DOOR_URGENT_MS ? "one-way-urgent" : null;
	return parkedMs > OTHER_GATE_WAKE_MS ? "other-gate" : null;
}

function parkedSeconds(run: AxiParkedRun, nowMs: number, parkedSinceMs?: number | null): number {
	return Math.floor((resolveParkedMs(run, nowMs, parkedSinceMs) ?? 0) / 1000);
}

/**
 * A finding's key names the run, its step, status and head, so a run that moves on is a new item and is told again,
 * even while an open question or hold keeps its repeats quiet (covered.ts).
 */
function stateKey(run: AxiParkedRun): string {
	return [run.runId, run.gateStep ?? run.status, run.gateStatus ?? run.status, run.head].join(":");
}

function parkedFindingText(repo: string, run: AxiParkedRun, seconds: number, urgent: boolean): string {
	const step = run.gateStep ?? "unknown";
	const body = `${repo} branch ${run.branch} runId ${run.runId} head ${run.head} parked at ${step} ${run.gateStatus} for ${seconds}s`;
	return urgent ? `[URGENT] ${body}` : body;
}

function settledMismatchText(repo: string, run: AxiParkedRun, threadId: string, seconds: number): string {
	const step = run.gateStep ?? run.status;
	const state = run.gateStatus ?? run.status;
	return `[URGENT] ${repo} linked thread ${threadId} is settled but runId ${run.runId} head ${run.head} is still ${state} at ${step} (${seconds}s); prepare-pr still open`;
}

function runStillOpen(run: AxiParkedRun): boolean {
	return isParkedGateStatus(run.gateStatus) || run.status === "running" || run.status === "awaiting_approval";
}

function wantsParked(filter: PreparePrKindFilter, kind: Exclude<ParkedFindingKind, null>): boolean {
	if (filter === "all") return true;
	if (filter === "one-way") return kind === "one-way-urgent";
	return kind === "other-gate";
}

function parkedFinding(o: {
	repo: string;
	run: AxiParkedRun;
	nowMs: number;
	since: number | null;
	kinds: PreparePrKindFilter;
}): Finding | undefined {
	const kind = parkedKind(o.run, o.nowMs, o.since);
	if (!kind || !wantsParked(o.kinds, kind)) return undefined;
	const urgent = kind === "one-way-urgent";
	return {
		dedupKey: `prepare-pr:${stateKey(o.run)}`,
		text: parkedFindingText(o.repo, o.run, parkedSeconds(o.run, o.nowMs, o.since), urgent),
		repeatIntervalMs: urgent ? PREPARE_PR_REMINDER_MS : OTHER_GATE_WAKE_MS,
		subject: { kind: "run", id: o.run.runId },
	};
}

function mismatchFinding(o: {
	repo: string;
	link: PreparePrLink;
	run: AxiParkedRun;
	nowMs: number;
	since: number | null;
}): Finding | undefined {
	if (o.link.clearedAt != null || !runStillOpen(o.run)) return undefined;
	return {
		dedupKey: `${SETTLED_MISMATCH}${stateKey(o.run)}`,
		text: settledMismatchText(o.repo, o.run, o.link.threadId, parkedSeconds(o.run, o.nowMs, o.since)),
		repeatIntervalMs: ONE_WAY_DOOR_URGENT_MS,
		subject: { kind: "run", id: o.run.runId },
	};
}

function parkedFindingsFor(o: {
	repo: string;
	runs: readonly AxiParkedRun[];
	nowMs: number;
	kinds: PreparePrKindFilter;
	parkedSinceByRun?: ReadonlyMap<string, number>;
}): Finding[] {
	const out: Finding[] = [];
	for (const run of o.runs) {
		const since = o.parkedSinceByRun?.get(run.runId) ?? null;
		requireParkedAge(run, o.nowMs, since);
		const f = parkedFinding({ repo: o.repo, run, nowMs: o.nowMs, since, kinds: o.kinds });
		if (f) out.push(f);
	}
	return out;
}

function mismatchFindingsFor(o: {
	repo: string;
	runs: readonly AxiParkedRun[];
	nowMs: number;
	links: readonly PreparePrLink[];
	settled: ReadonlySet<string>;
	parkedSinceByRun?: ReadonlyMap<string, number>;
	already: Set<string>;
}): Finding[] {
	const out: Finding[] = [];
	const byId = new Map(o.runs.map((r) => [r.runId, r]));
	for (const link of o.links) {
		if (!o.settled.has(link.threadId)) continue;
		const run = byId.get(link.runId);
		if (!run) continue;
		const f = mismatchFinding({
			repo: o.repo,
			link,
			run,
			nowMs: o.nowMs,
			since: o.parkedSinceByRun?.get(run.runId) ?? null,
		});
		if (!f || o.already.has(f.dedupKey)) continue;
		o.already.add(f.dedupKey);
		out.push(f);
	}
	return out;
}

/** Pure: findings for one repo's parked runs + optional settled mismatches (other/all only). */
export function preparePrFindings(o: {
	repo: string;
	runs: readonly AxiParkedRun[];
	nowMs: number;
	parkedSinceByRun?: ReadonlyMap<string, number>;
	links?: readonly PreparePrLink[];
	settledThreadIds?: ReadonlySet<string>;
	/** Default all (CLI). Built-in sources pass one-way or other. */
	kinds?: PreparePrKindFilter;
}): Finding[] {
	const kinds = o.kinds ?? "all";
	const parked = parkedFindingsFor({
		repo: o.repo,
		runs: o.runs,
		nowMs: o.nowMs,
		kinds,
		...(o.parkedSinceByRun ? { parkedSinceByRun: o.parkedSinceByRun } : {}),
	});
	const already = new Set(parked.map((f) => f.dedupKey));
	const wantMismatch = kinds === "all" || kinds === "other";
	if (!wantMismatch || !o.settledThreadIds || !o.links?.length) return parked;
	return [
		...parked,
		...mismatchFindingsFor({
			repo: o.repo,
			runs: o.runs,
			nowMs: o.nowMs,
			links: o.links,
			settled: o.settledThreadIds,
			already,
			...(o.parkedSinceByRun ? { parkedSinceByRun: o.parkedSinceByRun } : {}),
		}),
	];
}
