import { describe, expect, test } from "bun:test";
import { listOpenPrs, parseBatchPr } from "./query.ts";

const node = (n: number, over: Record<string, unknown> = {}) => ({
	number: n,
	title: `PR ${n}`,
	isDraft: false,
	mergeable: "MERGEABLE",
	headRefOid: `${n}`.padStart(40, "b"),
	comments: { nodes: [{ body: "@bors r+" }] },
	commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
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
			calls.push(vars.endCursor ?? "");
			if (!vars.endCursor) return page([node(1)], "c2");
			return page([node(2, { comments: { nodes: [] } })], null);
		});
		expect(calls).toEqual(["", "c2"]);
		expect(prs.map((p) => p.number)).toEqual([1, 2]);
		expect(prs[0]?.rplus).toBe(true);
		expect(prs[1]?.rplus).toBe(false);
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
});
