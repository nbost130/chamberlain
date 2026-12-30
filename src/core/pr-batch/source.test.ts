import { describe, expect, test } from "bun:test";
import { memStore } from "../../testing/store.ts";
import { evaluateSource, recordEvaluation } from "../items/source.ts";
import { parsePrBatch } from "./config.ts";
import { conflictKey } from "./findings.ts";
import { prBatchSource } from "./source.ts";

const head = "3".padStart(40, "c");

const node = (mergeable: string) => ({
	number: 3,
	title: "PR 3",
	isDraft: false,
	mergeable,
	headRefOid: head,
	comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
	baseRef: {
		branchProtectionRule: null,
		rules: { pageInfo: { hasNextPage: false }, nodes: [] },
	},
	commits: {
		nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [] } } } }],
	},
});

const page = (mergeable: string) => ({
	data: {
		repository: {
			pullRequests: { nodes: [node(mergeable)], pageInfo: { hasNextPage: false, endCursor: null } },
		},
	},
});

describe("prBatchSource", () => {
	test("a GitHub outage notifies once, not on every run", async () => {
		const store = memStore();
		const src = prBatchSource(
			parsePrBatch({ enabled: true, repos: ["acme/app"], mode: "live" }),
			async () => {
				throw Error("GitHub GraphQL failed: timeout");
			},
			store,
		);
		const first = recordEvaluation(store, await evaluateSource(src), { now: 1 });
		const second = recordEvaluation(store, await evaluateSource(src), { now: 2 });
		expect(first.ok).toBe(false);
		expect(first.notified).toHaveLength(1);
		expect(second.notified).toHaveLength(0);
		store.close();
	});
	test("a conflict that goes UNKNOWN stays open, then MERGEABLE resolves it", async () => {
		const store = memStore();
		const cfg = parsePrBatch({ enabled: true, repos: ["acme/app"], mode: "live" });
		let mergeable = "CONFLICTING";
		const src = prBatchSource(cfg, async () => page(mergeable), store);
		const key = conflictKey("acme/app", {
			number: 3,
			title: "PR 3",
			head,
			draft: false,
			mergeable: "CONFLICTING",
			checks: "green",
			queued: false,
		});
		recordEvaluation(store, await evaluateSource(src), { now: 1 });
		expect(store.items.get("check:pr-batch", key)?.status).toBe("triggered");
		mergeable = "UNKNOWN";
		recordEvaluation(store, await evaluateSource(src), { now: 2 });
		expect(store.items.get("check:pr-batch", key)?.status).toBe("triggered");
		mergeable = "CONFLICTING";
		recordEvaluation(store, await evaluateSource(src), { now: 3 });
		expect(store.items.get("check:pr-batch", key)?.status).toBe("triggered");
		expect(store.items.get("check:pr-batch", key)?.notificationCount).toBe(1);
		mergeable = "MERGEABLE";
		recordEvaluation(store, await evaluateSource(src), { now: 4 });
		expect(store.items.get("check:pr-batch", key)?.status).toBe("resolved");
		store.close();
	});
});
