import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ghGraphql, listOpenPrs, parseBatchPr } from "./query.ts";

const headOf = (n: number) => `${n}`.padStart(40, "b");

const contexts = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false }, nodes });
const comments = (nodes: unknown[], previous = false, startCursor: string | null = null) => ({
	pageInfo: { hasPreviousPage: previous, startCursor },
	nodes,
});
const emptyRules = { pageInfo: { hasNextPage: false }, nodes: [] };

const node = (over: Record<string, unknown> = {}) => ({
	number: 1,
	title: "PR 1",
	isDraft: false,
	mergeable: "MERGEABLE",
	headRefOid: headOf(1),
	comments: comments([
		{ body: `:pushpin: Commit ${headOf(1)} has been approved by bot`, author: { __typename: "Bot" } },
	]),
	baseRef: {
		branchProtectionRule: null,
		rules: {
			pageInfo: { hasNextPage: false },
			nodes: [{ type: "REQUIRED_STATUS_CHECKS", parameters: { requiredStatusChecks: [{ context: "ci" }] } }],
		},
	},
	commits: {
		nodes: [
			{
				commit: {
					statusCheckRollup: {
						contexts: contexts([{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-01-01" }]),
					},
				},
			},
		],
	},
	...over,
});

describe("pr-batch review regressions", () => {
	test("a missing classic branch-protection check is not green", () => {
		expect(
			parseBatchPr(
				node({
					baseRef: {
						branchProtectionRule: { requiredStatusChecks: [{ context: "ci", app: null }] },
						rules: emptyRules,
					},
					commits: { nodes: [{ commit: { statusCheckRollup: { contexts: contexts([]) } } }] },
				}),
			).checks,
		).toBe("pending");
	});
	test("an app-scoped required check ignores a success from another app", () => {
		const required = {
			branchProtectionRule: { requiredStatusChecks: [{ context: "ci", app: { databaseId: 42 } }] },
			rules: emptyRules,
		};
		const run = (app: number) =>
			node({
				baseRef: required,
				commits: {
					nodes: [
						{
							commit: {
								statusCheckRollup: {
									contexts: contexts([
										{
											name: "ci",
											status: "COMPLETED",
											conclusion: "SUCCESS",
											startedAt: "2026-01-02",
											checkSuite: { createdAt: "2026-01-02", app: { databaseId: app } },
										},
									]),
								},
							},
						},
					],
				},
			});
		expect(parseBatchPr(run(7)).checks).toBe("pending");
		expect(parseBatchPr(run(42)).checks).toBe("green");
	});
	test("a newer queued rerun of a required check is pending, not the older success", () => {
		expect(
			parseBatchPr(
				node({
					commits: {
						nodes: [
							{
								commit: {
									statusCheckRollup: {
										contexts: contexts([
											{
												name: "ci",
												databaseId: 1,
												status: "COMPLETED",
												conclusion: "SUCCESS",
												checkSuite: { id: "s1", app: { databaseId: 1 } },
											},
											{
												name: "ci",
												databaseId: 2,
												status: "QUEUED",
												conclusion: null,
												checkSuite: { id: "s1", app: { databaseId: 1 } },
											},
										]),
									},
								},
							},
						],
					},
				}),
			).checks,
		).toBe("pending");
	});
	test("more than 50 later comments do not hide the current-head bot approval", async () => {
		const approval = {
			body: `:pushpin: Commit ${headOf(1)} has been approved by bot`,
			author: { __typename: "Bot" },
		};
		const newer = Array.from({ length: 50 }, (_, i) => ({ body: `later ${i}`, author: { __typename: "User" } }));
		const prs = await listOpenPrs("acme/app", async (q, vars) => {
			if (q.includes("pullRequest(number:")) {
				expect(vars.number).toBe(1);
				expect(vars.before).toBe("c0");
				return { data: { repository: { pullRequest: { comments: comments([approval]) } } } };
			}
			return {
				data: {
					repository: {
						pullRequests: {
							nodes: [node({ comments: comments(newer, true, "c0") })],
							pageInfo: { hasNextPage: false, endCursor: null },
						},
					},
				},
			};
		});
		expect(prs[0]?.queued).toBe(true);
		expect(() => parseBatchPr(node({ comments: comments(newer, true, "c0") }))).toThrow("another page");
	});
	test("ghGraphql sends the query as JSON on stdin so gh and gh-axi wrappers accept it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pr-batch-gh-"));
		const stub = join(dir, "gh-stub");
		writeFileSync(
			stub,
			`#!/usr/bin/env bun
const chunks: Buffer[] = [];
for await (const c of Bun.stdin.stream()) chunks.push(Buffer.from(c));
if (process.argv.includes("-f")) process.exit(3);
if (!process.argv.includes("--input") || !process.argv.includes("-")) process.exit(4);
const body = JSON.parse(Buffer.concat(chunks).toString());
if (typeof body.query !== "string" || !body.variables) process.exit(5);
process.stdout.write(JSON.stringify({ data: { ok: true, query: body.query, variables: body.variables } }));
`,
			{ mode: 0o700 },
		);
		chmodSync(stub, 0o700);
		const prev = process.env.CHAMBERLAIN_GH;
		process.env.CHAMBERLAIN_GH = stub;
		try {
			const reply = (await ghGraphql("query { viewer { login } }", { owner: "acme" })) as {
				data: { ok: boolean; query: string; variables: { owner: string } };
			};
			expect(reply.data.ok).toBe(true);
			expect(reply.data.query).toBe("query { viewer { login } }");
			expect(reply.data.variables.owner).toBe("acme");
		} finally {
			if (prev === undefined) delete process.env.CHAMBERLAIN_GH;
			else process.env.CHAMBERLAIN_GH = prev;
		}
	});
});
