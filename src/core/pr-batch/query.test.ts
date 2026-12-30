import { describe, expect, test } from "bun:test";
import { listOpenPrs, parseBatchPr } from "./query.ts";

const headOf = (n: number) => `${n}`.padStart(40, "b");

const contexts = (nodes: unknown[], next = false) => ({
	pageInfo: { hasNextPage: next },
	nodes,
});

const rules = (names: string[], next = false) => ({
	pageInfo: { hasNextPage: next },
	nodes: names.length
		? [
				{
					type: "REQUIRED_STATUS_CHECKS",
					parameters: { requiredStatusChecks: names.map((context) => ({ context })) },
				},
			]
		: [],
});

const comments = (nodes: unknown[]) => ({
	pageInfo: { hasPreviousPage: false, startCursor: null },
	nodes,
});

const node = (n: number, over: Record<string, unknown> = {}) => ({
	number: n,
	title: `PR ${n}`,
	isDraft: false,
	mergeable: "MERGEABLE",
	headRefOid: headOf(n),
	comments: comments([
		{ body: `:pushpin: Commit ${headOf(n)} has been approved by bot`, author: { __typename: "Bot" } },
	]),
	baseRef: { branchProtectionRule: null, rules: rules(["ci"]) },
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

const page = (nodes: unknown[], next: string | null) => ({
	data: {
		repository: {
			pullRequests: {
				nodes,
				pageInfo: { hasNextPage: next !== null, endCursor: next },
			},
		},
	},
});

describe("listOpenPrs", () => {
	test("follows the cursor until the last page", async () => {
		const calls: string[] = [];
		const prs = await listOpenPrs("acme/app", async (_q, vars) => {
			calls.push(String(vars.endCursor ?? ""));
			if (!vars.endCursor) return page([node(1)], "c2");
			return page([node(2, { comments: comments([]) })], null);
		});
		expect(calls).toEqual(["", "c2"]);
		expect(prs.map((p) => p.number)).toEqual([1, 2]);
		expect(prs[0]?.queued).toBe(true);
		expect(prs[1]?.queued).toBe(false);
		expect(prs[0]?.checks).toBe("green");
	});
	test("fails closed on GraphQL errors, a missing cursor, or an unreadable node", async () => {
		await expect(listOpenPrs("acme/app", async () => ({ errors: [{ message: "nope" }] }))).rejects.toThrow(
			"GraphQL returned errors",
		);
		await expect(listOpenPrs("acme/app", async () => page([node(1)], null as unknown as string))).resolves.toHaveLength(
			1,
		);
		await expect(
			listOpenPrs("acme/app", async () => ({
				data: { repository: { pullRequests: { nodes: [node(1)], pageInfo: { hasNextPage: true, endCursor: null } } } },
			})),
		).rejects.toThrow("without a cursor");
		expect(() => parseBatchPr({ number: 1 })).toThrow("no title");
	});
	test("human r+ is not queued, a stale bot approval is not queued, and a later bot approval of the new head is", () => {
		expect(
			parseBatchPr(node(1, { comments: comments([{ body: "@bors r+", author: { __typename: "User" } }]) })).queued,
		).toBe(false);
		expect(
			parseBatchPr(
				node(1, {
					comments: comments([
						{
							body: `:pushpin: Commit ${headOf(9)} has been approved by bot`,
							author: { __typename: "Bot" },
						},
					]),
				}),
			).queued,
		).toBe(false);
		expect(parseBatchPr(node(1)).queued).toBe(true);
	});
	test("a failing optional check does not fail the PR when required checks are green", () => {
		const parsed = parseBatchPr(
			node(1, {
				commits: {
					nodes: [
						{
							commit: {
								statusCheckRollup: {
									contexts: contexts([
										{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-01-02" },
										{ name: "lint-optional", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-01-02" },
									]),
								},
							},
						},
					],
				},
			}),
		);
		expect(parsed.checks).toBe("green");
	});
	test("a missing or cancelled required check is neither green nor failed", () => {
		expect(
			parseBatchPr(
				node(1, {
					commits: { nodes: [{ commit: { statusCheckRollup: { contexts: contexts([]) } } }] },
				}),
			).checks,
		).toBe("pending");
		expect(
			parseBatchPr(
				node(1, {
					commits: {
						nodes: [
							{
								commit: {
									statusCheckRollup: {
										contexts: contexts([
											{ name: "ci", status: "COMPLETED", conclusion: "CANCELLED", startedAt: "2026-01-02" },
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
	test("with no required-check rules every context counts, and truncated pages throw", () => {
		expect(
			parseBatchPr(
				node(1, {
					baseRef: { branchProtectionRule: null, rules: rules([]) },
					commits: {
						nodes: [
							{
								commit: {
									statusCheckRollup: {
										contexts: contexts([
											{ name: "lint-optional", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-01-02" },
										]),
									},
								},
							},
						],
					},
				}),
			).checks,
		).toBe("failed");
		expect(() =>
			parseBatchPr(node(1, { baseRef: { branchProtectionRule: null, rules: rules(["ci"], true) } })),
		).toThrow("another page");
		expect(() =>
			parseBatchPr(
				node(1, {
					commits: {
						nodes: [{ commit: { statusCheckRollup: { contexts: contexts([], true) } } }],
					},
				}),
			),
		).toThrow("another page");
	});
	test("the latest entry per check name wins", () => {
		expect(
			parseBatchPr(
				node(1, {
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
												conclusion: "FAILURE",
												checkSuite: { id: "s1", app: { databaseId: 1 } },
											},
											{
												name: "ci",
												databaseId: 2,
												status: "COMPLETED",
												conclusion: "SUCCESS",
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
		).toBe("green");
	});
});
