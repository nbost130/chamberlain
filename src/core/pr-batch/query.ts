/**
 * One GraphQL query per page of open pull requests (`first: 100` + cursor). Fail closed: a missing page, a GraphQL error,
 * a truncated rules or contexts list, truncated comments that still hide the queue state, or a node that cannot be read
 * throws, so the check is in error rather than quietly short. Comment pages older than the last 50 are fetched when needed.
 */
import { execFile } from "node:child_process";
import { setting } from "../config/layout.ts";
import { asRecord, checkEntries, requiredContexts, requiredVerdict } from "./checks.ts";
import { type BatchPr, type BotComment, type Mergeable, rplusQueued } from "./findings.ts";

type GraphqlVars = Record<string, string | number>;
export type GraphqlRead = (query: string, vars: GraphqlVars) => Promise<unknown>;

const PR_BATCH_QUERY = `query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, after: $endCursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title isDraft mergeable headRefOid
        comments(last: 50) { pageInfo { hasPreviousPage startCursor } nodes { body author { __typename } } }
        baseRef {
          branchProtectionRule { requiredStatusChecks { context app { databaseId } } requiredStatusCheckContexts }
          rules(first: 50) { pageInfo { hasNextPage } nodes { type parameters { ... on RequiredStatusChecksParameters { requiredStatusChecks { context integrationId } } } } }
        }
        commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { pageInfo { hasNextPage } nodes { ... on CheckRun { name databaseId status conclusion startedAt checkSuite { app { databaseId } } } ... on StatusContext { context state createdAt avatarUrl creator { __typename } } } } } } } }
      }
    }
  }
}`;

const COMMENT_QUERY = `query($owner: String!, $name: String!, $number: Int!, $before: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      comments(last: 50, before: $before) {
        pageInfo { hasPreviousPage startCursor }
        nodes { body author { __typename } }
      }
    }
  }
}`;

const PAGE_CAP = 20;
const COMMENT_PAGE_CAP = 20;
const MERGEABLE = new Set(["MERGEABLE", "CONFLICTING", "UNKNOWN"]);

type Page = { nodes: unknown[]; hasNextPage: boolean; endCursor: string | null };
type CommentPage = { nodes: unknown[]; hasPreviousPage: boolean; startCursor: string | null };

function graphqlRepo(raw: unknown): Record<string, unknown> {
	const root = asRecord(raw, "GraphQL reply");
	if (Array.isArray(root.errors) && root.errors.length) throw Error("pr-batch: GraphQL returned errors");
	return asRecord(asRecord(root.data, "GraphQL data").repository, "repository");
}

function graphqlPage(raw: unknown): Page {
	const repo = graphqlRepo(raw);
	const conn = asRecord(repo.pullRequests, "pullRequests");
	if (!Array.isArray(conn.nodes)) throw Error("pr-batch: pullRequests.nodes is not a list");
	const info = asRecord(conn.pageInfo, "pageInfo");
	if (typeof info.hasNextPage !== "boolean") throw Error("pr-batch: pageInfo.hasNextPage missing");
	const cursor = info.endCursor;
	if (cursor !== null && cursor !== undefined && typeof cursor !== "string")
		throw Error("pr-batch: pageInfo.endCursor is not a string");
	return { nodes: conn.nodes, hasNextPage: info.hasNextPage, endCursor: typeof cursor === "string" ? cursor : null };
}

function commentPage(raw: unknown): CommentPage {
	const comments = asRecord(raw, "comments");
	if (!Array.isArray(comments.nodes)) throw Error("pr-batch: comments.nodes is not a list");
	const info = asRecord(comments.pageInfo, "comments.pageInfo");
	if (typeof info.hasPreviousPage !== "boolean") throw Error("pr-batch: comments.pageInfo.hasPreviousPage missing");
	const cursor = info.startCursor;
	if (cursor !== null && cursor !== undefined && typeof cursor !== "string")
		throw Error("pr-batch: comments.pageInfo.startCursor is not a string");
	return {
		nodes: comments.nodes,
		hasPreviousPage: info.hasPreviousPage,
		startCursor: typeof cursor === "string" ? cursor : null,
	};
}

function commentRows(nodes: unknown[]): BotComment[] {
	return nodes.map((n, i) => {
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

function commentsOf(raw: unknown): unknown {
	return asRecord(raw, "pull request").comments;
}

/** Pure: one GraphQL pull-request node as a BatchPr. Comment history must already be complete. */
export function parseBatchPr(raw: unknown): BatchPr {
	const n = asRecord(raw, "pull request");
	if (typeof n.number !== "number" || !Number.isSafeInteger(n.number) || n.number < 1)
		throw Error("pr-batch: pull request number missing");
	if (typeof n.title !== "string") throw Error(`pr-batch: PR ${n.number} has no title`);
	if (typeof n.isDraft !== "boolean") throw Error(`pr-batch: PR ${n.number} has no draft flag`);
	if (typeof n.mergeable !== "string" || !MERGEABLE.has(n.mergeable))
		throw Error(`pr-batch: PR ${n.number} has unknown mergeable`);
	if (typeof n.headRefOid !== "string" || !n.headRefOid) throw Error(`pr-batch: PR ${n.number} has no head`);
	const comments = commentPage(n.comments);
	if (comments.hasPreviousPage) throw Error(`pr-batch: PR ${n.number} comments have another page`);
	return {
		number: n.number,
		title: n.title,
		head: n.headRefOid,
		draft: n.isDraft,
		mergeable: n.mergeable as Mergeable,
		checks: requiredVerdict(requiredContexts(n.baseRef), checkEntries(rollupOf(n.commits))),
		queued: rplusQueued(commentRows(comments.nodes), n.headRefOid),
	};
}

function splitRepo(repo: string): { owner: string; name: string } {
	const [owner, name] = repo.split("/");
	if (!owner || !name) throw Error(`pr-batch: ${repo} is not owner/name`);
	return { owner, name };
}

function commentReply(raw: unknown): unknown {
	return asRecord(graphqlRepo(raw).pullRequest, "pullRequest").comments;
}

/** Load older comment pages until the bot-approval window is complete. */
async function withFullComments(owner: string, name: string, raw: unknown, graphql: GraphqlRead): Promise<unknown> {
	const n = asRecord(raw, "pull request");
	if (typeof n.number !== "number" || !Number.isSafeInteger(n.number) || n.number < 1)
		throw Error("pr-batch: pull request number missing");
	let page = commentPage(commentsOf(n));
	const nodes = [...page.nodes];
	for (let i = 0; page.hasPreviousPage; i++) {
		if (i >= COMMENT_PAGE_CAP)
			throw Error(`pr-batch: PR ${n.number} comments run past ${COMMENT_PAGE_CAP * 50}, so the history is incomplete`);
		if (!page.startCursor) throw Error(`pr-batch: PR ${n.number} comments have another page without a cursor`);
		page = commentPage(
			commentReply(await graphql(COMMENT_QUERY, { owner, name, number: n.number, before: page.startCursor })),
		);
		nodes.unshift(...page.nodes);
	}
	return { ...n, comments: { pageInfo: { hasPreviousPage: false, startCursor: page.startCursor }, nodes } };
}

/** Every open PR of one repository, page by page. Throws when a page cannot be read in full. */
export async function listOpenPrs(repo: string, graphql: GraphqlRead): Promise<BatchPr[]> {
	const { owner, name } = splitRepo(repo);
	const out: BatchPr[] = [];
	let cursor = "";
	for (let page = 0; page < PAGE_CAP; page++) {
		const vars: GraphqlVars = { owner, name };
		if (cursor) vars.endCursor = cursor;
		const parsed = graphqlPage(await graphql(PR_BATCH_QUERY, vars));
		for (const node of parsed.nodes) out.push(parseBatchPr(await withFullComments(owner, name, node, graphql)));
		if (!parsed.hasNextPage) return out;
		if (!parsed.endCursor) throw Error(`pr-batch: ${repo} has another page without a cursor`);
		cursor = parsed.endCursor;
	}
	throw Error(`pr-batch: ${repo} open PRs run past ${PAGE_CAP * 100}, so the list is incomplete`);
}

/** Live GraphQL read through `gh` (or the configured wrapper). JSON `--input` so wrappers that reject `-f` still work. */
export const ghGraphql: GraphqlRead = (query, vars) =>
	new Promise((resolve, reject) => {
		const child = execFile(
			setting("gh") ?? "gh",
			["api", "-X", "POST", "graphql", "--input", "-"],
			{ timeout: 30_000, maxBuffer: 16 << 20 },
			(err, stdout, stderr) => {
				if (err)
					return reject(
						Error(`GitHub GraphQL failed: ${(stderr || err.message).toString().replace(/\s+/g, " ").slice(0, 160)}`),
					);
				try {
					resolve(JSON.parse(stdout));
				} catch {
					reject(Error(`GitHub GraphQL gave no JSON: ${stdout.slice(0, 80)}`));
				}
			},
		);
		child.stdin?.on("error", (err) => reject(Error(`GitHub GraphQL stdin failed: ${err.message}`)));
		child.stdin?.end(JSON.stringify({ query, variables: vars }));
	});
