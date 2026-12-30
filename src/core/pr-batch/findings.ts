/**
 * Pure: open pull requests → pr-batch findings. Signals: ready for r+, a rollup-ready batch of queued PRs, required-check
 * failures, merge conflicts. Drafts skip per-PR signals. An open rollup, including a draft, suppresses batch-ready.
 */
import type { Finding } from "../items/source.ts";
import type { CheckVerdict } from "./checks.ts";
import { ROLLUP_TITLE } from "./config.ts";

export type Mergeable = "MERGEABLE" | "CONFLICTING" | "UNKNOWN";

export type BatchPr = {
	number: number;
	title: string;
	head: string;
	draft: boolean;
	mergeable: Mergeable;
	checks: CheckVerdict;
	queued: boolean;
};

export type BotComment = { body: string; bot: boolean };

const clip = (s: string, n: number) => (s.length <= n ? s : s.slice(0, n));

const head8 = (head: string) => head.slice(0, 8);

function green(pr: BatchPr): boolean {
	return !pr.draft && pr.mergeable === "MERGEABLE" && pr.checks === "green";
}

export function conflictKey(repo: string, pr: BatchPr): string {
	return `conflict:${repo}#${pr.number}:${pr.head}`;
}

function prFinding(repo: string, pr: BatchPr, kind: string, text: string): Finding {
	return {
		dedupKey: `${kind}:${repo}#${pr.number}:${pr.head}`,
		text: clip(text, 400),
		subject: { kind: "pr", id: `${repo}#${pr.number}` },
	};
}

function holdConflict(pr: BatchPr, open: ((key: string) => boolean) | undefined, repo: string): boolean {
	if (pr.mergeable === "CONFLICTING") return true;
	return pr.mergeable === "UNKNOWN" && open?.(conflictKey(repo, pr)) === true;
}

function signalFindings(
	repo: string,
	prs: readonly BatchPr[],
	conflictOpen: ((key: string) => boolean) | undefined,
): Finding[] {
	const out: Finding[] = [];
	for (const pr of prs) {
		if (pr.draft) continue;
		const label = `${repo}#${pr.number} (${clip(pr.title, 80)})`;
		if (green(pr) && !pr.queued && !ROLLUP_TITLE.test(pr.title))
			out.push(prFinding(repo, pr, "ready", `${label} is ready for r+ at ${head8(pr.head)}.`));
		if (holdConflict(pr, conflictOpen, repo))
			out.push(prFinding(repo, pr, "conflict", `${label} conflicts with its base at ${head8(pr.head)}.`));
		if (pr.checks === "failed")
			out.push(prFinding(repo, pr, "fail", `${label} has failing checks at ${head8(pr.head)}.`));
	}
	return out;
}

function batchFinding(repo: string, prs: readonly BatchPr[], batchSize: number): Finding[] {
	if (prs.some((p) => ROLLUP_TITLE.test(p.title))) return [];
	const queued = prs.filter((p) => p.queued && !ROLLUP_TITLE.test(p.title));
	if (!queued.length || queued.length < batchSize) return [];
	const ids = queued
		.map((p) => p.number)
		.sort((a, b) => a - b)
		.join(",");
	return [
		{
			dedupKey: `batch:${repo}`,
			text: clip(
				`${repo}: ${queued.length} queued PRs are ready for a rollup (threshold ${batchSize}) and no rollup PR is open: ${ids}.`,
				400,
			),
		},
	];
}

/** Pure: findings for one repo's open PRs. `conflictOpen` re-emits an unresolved conflict while mergeable is UNKNOWN. */
export function prBatchFindings(
	repo: string,
	prs: readonly BatchPr[],
	batchSize: number,
	conflictOpen?: (key: string) => boolean,
): Finding[] {
	return [...signalFindings(repo, prs, conflictOpen), ...batchFinding(repo, prs, batchSize)];
}

const UNAPPROVED = "This pull request was unapproved";
const RMINUS = /@bors\s+r-/i;

/** Pure: queued only when a bot approved this head, until a later bot unapproval or r-. */
export function rplusQueued(comments: readonly BotComment[], head: string): boolean {
	const approved = `:pushpin: Commit ${head} has been approved`;
	let queued = false;
	for (const c of comments) {
		if (!c.bot) continue;
		if (c.body.startsWith(approved)) queued = true;
		else if (c.body.startsWith(UNAPPROVED) || RMINUS.test(c.body)) queued = false;
	}
	return queued;
}
