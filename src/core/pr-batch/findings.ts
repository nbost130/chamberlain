/**
 * Pure: open pull requests → pr-batch findings. Four signals: r+ queued, a rollup-ready batch, check failures, merge conflicts.
 * Drafts are skipped. A finding the next pass stops reporting is resolved by the item system.
 */
import type { Finding } from "../items/source.ts";
import type { PrBatchRepo } from "./config.ts";

export type CheckRollup = "SUCCESS" | "FAILURE" | "ERROR" | "PENDING" | "EXPECTED" | null;
export type Mergeable = "MERGEABLE" | "CONFLICTING" | "UNKNOWN";

export type BatchPr = {
	number: number;
	title: string;
	head: string;
	draft: boolean;
	mergeable: Mergeable;
	checks: CheckRollup;
	rplus: boolean;
};

const clip = (s: string, n: number) => (s.length <= n ? s : s.slice(0, n));

const head8 = (head: string) => head.slice(0, 8);

function isRollup(title: string, pattern: RegExp): boolean {
	return pattern.test(title);
}

function green(pr: BatchPr): boolean {
	return !pr.draft && pr.mergeable === "MERGEABLE" && pr.checks === "SUCCESS";
}

function prFinding(repo: string, pr: BatchPr, kind: string, text: string): Finding {
	return {
		dedupKey: `${kind}:${repo}#${pr.number}:${pr.head}`,
		text: clip(text, 400),
		subject: { kind: "pr", id: `${repo}#${pr.number}` },
	};
}

function signalFindings(repo: string, prs: readonly BatchPr[]): Finding[] {
	const out: Finding[] = [];
	for (const pr of prs) {
		if (pr.draft) continue;
		const label = `${repo}#${pr.number} (${clip(pr.title, 80)})`;
		if (pr.rplus)
			out.push({
				dedupKey: `rplus:${repo}#${pr.number}`,
				text: clip(`${label} is queued with r+ at ${head8(pr.head)}.`, 400),
				subject: { kind: "pr", id: `${repo}#${pr.number}` },
			});
		if (pr.mergeable === "CONFLICTING")
			out.push(prFinding(repo, pr, "conflict", `${label} conflicts with its base at ${head8(pr.head)}.`));
		if (pr.checks === "FAILURE" || pr.checks === "ERROR")
			out.push(prFinding(repo, pr, "fail", `${label} has failing checks at ${head8(pr.head)}.`));
	}
	return out;
}

function batchFinding(target: PrBatchRepo, prs: readonly BatchPr[], rollup: RegExp): Finding[] {
	const openRollup = prs.some((p) => !p.draft && isRollup(p.title, rollup));
	if (openRollup) return [];
	const ready = prs.filter((p) => green(p) && !isRollup(p.title, rollup));
	if (ready.length < target.batchSize) return [];
	const ids = ready
		.map((p) => p.number)
		.sort((a, b) => a - b)
		.join(",");
	return [
		{
			dedupKey: `batch:${target.repo}:${ids}`,
			text: clip(
				`${target.repo}: ${ready.length} green PRs are ready for a rollup (threshold ${target.batchSize}) and no rollup PR is open: ${ids}.`,
				400,
			),
		},
	];
}

/** Pure: findings for one repo's open PRs. */
export function prBatchFindings(target: PrBatchRepo, prs: readonly BatchPr[], rollupTitle: string): Finding[] {
	const rollup = new RegExp(rollupTitle, "i");
	return [...signalFindings(target.repo, prs), ...batchFinding(target, prs, rollup)];
}

const RPLUS = /@bors\s+r\+/i;
const RMINUS = /@bors\s+r-/i;

/** Pure: whether the latest r+ / r- comment leaves the PR queued. */
export function rplusQueued(comments: readonly string[]): boolean {
	let queued = false;
	for (const body of comments) {
		if (RMINUS.test(body)) queued = false;
		else if (RPLUS.test(body)) queued = true;
	}
	return queued;
}
