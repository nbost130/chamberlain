/**
 * Sweep check `ready`: open PRs that target main, approved at their head, every latest check passed, mergeable.
 * Reads GitHub with `gh api` (no AXI body cap). Finding key `<n>:<head>`, matching the previous overlay check.
 */
import type { GhRead } from "../decide/hold-lookup.ts";

export type ReadyPr = { number: number; title: string; head: string };

const OPEN_JQ = "[.[]|select(.draft|not)|{n:.number,t:.title[0:80],h:.head.sha}]";
const REVIEW_JQ = '[.[]|select(.state!="COMMENTED")|{u:.user.login,s:.state,c:.commit_id}]';
const CHECK_JQ =
	'[.check_runs[]|{name,conclusion,status,t:(.completed_at // "9999")}]|group_by(.name)|map(sort_by(.t)|last)|map(select(.status!="completed" or (.conclusion|IN("success","neutral","skipped")|not)))|map(.name)';

type OpenRow = { n: number; t: string; h: string };
type ReviewRow = { u: string; s: string; c: string };

function asArray<T>(v: unknown, what: string): T[] {
	if (!Array.isArray(v)) throw Error(`ready: ${what} is not a list`);
	return v as T[];
}

async function openPrs(repo: string, gh: GhRead): Promise<OpenRow[]> {
	const out: OpenRow[] = [];
	for (let page = 1; page <= 5; page++) {
		const rows = asArray<OpenRow>(
			await gh(`repos/${repo}/pulls?state=open&base=main&per_page=100&page=${page}`, OPEN_JQ),
			"open PRs",
		);
		out.push(...rows);
		if (rows.length < 100) return out;
	}
	throw Error(`ready: more than 500 open PRs in ${repo}, so the list is incomplete`);
}

async function approvedAtHead(repo: string, pr: OpenRow, gh: GhRead): Promise<boolean> {
	const reviews = asArray<ReviewRow>(
		await gh(`repos/${repo}/pulls/${pr.n}/reviews?per_page=100`, REVIEW_JQ),
		"reviews",
	);
	const latest = new Map(reviews.map((r) => [r.u, r]));
	const states = [...latest.values()];
	return states.some((r) => r.s === "APPROVED" && r.c === pr.h) && !states.some((r) => r.s === "CHANGES_REQUESTED");
}

async function landable(repo: string, pr: OpenRow, gh: GhRead): Promise<boolean> {
	const bad = asArray<string>(
		await gh(`repos/${repo}/commits/${pr.h}/check-runs?per_page=100`, CHECK_JQ),
		"check-runs",
	);
	if (bad.length) return false;
	return (await gh(`repos/${repo}/pulls/${pr.n}`, ".mergeable")) === true;
}

/** PRs ready to land. Throws when GitHub cannot be read in full. */
export async function readyPrs(repo: string, gh: GhRead): Promise<ReadyPr[]> {
	const out: ReadyPr[] = [];
	for (const p of await openPrs(repo, gh)) {
		if (!(await approvedAtHead(repo, p, gh))) continue;
		if (await landable(repo, p, gh)) out.push({ number: p.n, title: p.t, head: p.h });
	}
	return out;
}

/** Pure: Chamberlain findings for ready PRs. Key `<n>:<head>`. */
export function readyFindings(prs: readonly ReadyPr[]) {
	return prs.map((p) => ({
		dedupKey: `${p.number}:${p.head}`,
		text: `PR #${p.number} (${p.title}) targets main, is approved at its head ${p.head.slice(0, 8)} and every check passed. Land it if it is yours to land.`,
		subject: { kind: "pr" as const, id: String(p.number) },
	}));
}
