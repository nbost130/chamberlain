/**
 * One GraphQL query per page of open pull requests (`first: 100` + cursor). Fail closed: a missing page, a GraphQL error,
 * a truncated rules or contexts list, or a node that cannot be read throws, so the check is in error rather than quietly short.
 */
import { execFile } from "node:child_process";
import { setting } from "../config/layout.ts";
import { asRecord, latestContexts, requiredContexts, requiredVerdict } from "./checks.ts";
import { type BatchPr, type BotComment, type Mergeable, rplusQueued } from "./findings.ts";

export type GraphqlRead = (query: string, vars: Record<string, string>) => Promise<unknown>;

const PR_BATCH_QUERY = `query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, after: $endCursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title isDraft mergeable headRefOid
        comments(last: 50) { nodes { body author { __typename } } }
        baseRef { rules(first: 50) { pageInfo { hasNextPage } nodes { type parameters { ... on RequiredStatusChecksParameters { requiredStatusChecks { context } } } } } }
        commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { pageInfo { hasNextPage } nodes { ... on CheckRun { name status conclusion startedAt } ... on StatusContext { context state createdAt } } } } } } }
      }
    }
  }
}`;

const PAGE_CAP = 20;
const MERGEABLE = new Set(["MERGEABLE", "CONFLICTING", "UNKNOWN"]);

type Page = { nodes: unknown[]; hasNextPage: boolean; endCursor: string | null };

function graphqlPage(raw: unknown): Page {
	const root = asRecord(raw, "GraphQL reply");
	if (Array.isArray(root.errors) && root.errors.length) throw Error("pr-batch: GraphQL returned errors");
	const data = asRecord(root.data, "GraphQL data");
	const repo = asRecord(data.repository, "repository");
	const conn = asRecord(repo.pullRequests, "pullRequests");
	if (!Array.isArray(conn.nodes)) throw Error("pr-batch: pullRequests.nodes is not a list");
	const info = asRecord(conn.pageInfo, "pageInfo");
	if (typeof info.hasNextPage !== "boolean") throw Error("pr-batch: pageInfo.hasNextPage missing");
	const cursor = info.endCursor;
	if (cursor !== null && cursor !== undefined && typeof cursor !== "string")
		throw Error("pr-batch: pageInfo.endCursor is not a string");
	return { nodes: conn.nodes, hasNextPage: info.hasNextPage, endCursor: typeof cursor === "string" ? cursor : null };
}

function commentRows(raw: unknown): BotComment[] {
	const comments = asRecord(raw, "comments");
	if (!Array.isArray(comments.nodes)) throw Error("pr-batch: comments.nodes is not a list");
	return comments.nodes.map((n, i) => {
		const row = asRecord(n, `comment ${i}`);
		if (typeof row.body !== "string") throw Error(`pr-batch: comment ${i} has no body`);
		const author = row.author;
		const bot =
			author !== null &&
			author !== undefined &&
			typeof author === "object" &&
			!Array.isArray(author) &&
			(author as { __typename?: unknown }).__typename === "Bot";
		return { body: row.body, bot };
	});
}

function rollupOf(raw: unknown): unknown {
	if (raw === null || raw === undefined) return null;
	const commits = asRecord(raw, "commits");
	if (!Array.isArray(commits.nodes) || !commits.nodes.length) return null;
	const commit = asRecord(asRecord(commits.nodes[0], "commit node").commit, "commit");
	return commit.statusCheckRollup ?? null;
}

/** Pure: one GraphQL pull-request node as a BatchPr. */
export function parseBatchPr(raw: unknown): BatchPr {
	const n = asRecord(raw, "pull request");
	if (typeof n.number !== "number" || !Number.isSafeInteger(n.number) || n.number < 1)
		throw Error("pr-batch: pull request number missing");
	if (typeof n.title !== "string") throw Error(`pr-batch: PR ${n.number} has no title`);
	if (typeof n.isDraft !== "boolean") throw Error(`pr-batch: PR ${n.number} has no draft flag`);
	if (typeof n.mergeable !== "string" || !MERGEABLE.has(n.mergeable))
		throw Error(`pr-batch: PR ${n.number} has unknown mergeable`);
	if (typeof n.headRefOid !== "string" || !n.headRefOid) throw Error(`pr-batch: PR ${n.number} has no head`);
	const latest = latestContexts(rollupOf(n.commits));
	return {
		number: n.number,
		title: n.title,
		head: n.headRefOid,
		draft: n.isDraft,
		mergeable: n.mergeable as Mergeable,
		checks: requiredVerdict(requiredContexts(n.baseRef), latest),
		queued: rplusQueued(commentRows(n.comments), n.headRefOid),
	};
}

function splitRepo(repo: string): { owner: string; name: string } {
	const [owner, name] = repo.split("/");
	if (!owner || !name) throw Error(`pr-batch: ${repo} is not owner/name`);
	return { owner, name };
}

/** Every open PR of one repository, page by page. Throws when a page cannot be read in full. */
export async function listOpenPrs(repo: string, graphql: GraphqlRead): Promise<BatchPr[]> {
	const { owner, name } = splitRepo(repo);
	const out: BatchPr[] = [];
	let cursor = "";
	for (let page = 0; page < PAGE_CAP; page++) {
		const vars: Record<string, string> = { owner, name };
		if (cursor) vars.endCursor = cursor;
		const parsed = graphqlPage(await graphql(PR_BATCH_QUERY, vars));
		out.push(...parsed.nodes.map(parseBatchPr));
		if (!parsed.hasNextPage) return out;
		if (!parsed.endCursor) throw Error(`pr-batch: ${repo} has another page without a cursor`);
		cursor = parsed.endCursor;
	}
	throw Error(`pr-batch: ${repo} open PRs run past ${PAGE_CAP * 100}, so the list is incomplete`);
}

/** Live GraphQL read through `gh` (or the configured wrapper). */
export const ghGraphql: GraphqlRead = (query, vars) =>
	new Promise((resolve, reject) => {
		const args = ["api", "graphql", "-f", `query=${query}`];
		for (const [k, v] of Object.entries(vars)) args.push("-f", `${k}=${v}`);
		execFile(setting("gh") ?? "gh", args, { timeout: 30_000, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
			if (err)
				return reject(
					Error(`GitHub GraphQL failed: ${(stderr || err.message).toString().replace(/\s+/g, " ").slice(0, 160)}`),
				);
			try {
				resolve(JSON.parse(stdout));
			} catch {
				reject(Error(`GitHub GraphQL gave no JSON: ${stdout.slice(0, 80)}`));
			}
		});
	});
