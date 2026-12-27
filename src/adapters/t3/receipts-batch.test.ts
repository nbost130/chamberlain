import { expect, test } from "bun:test";
import { useStewardSwitchFixtures } from "../../testing/steward-switch-fixtures.ts";
import { fakeT3 } from "../../testing/steward-switch-t3-fixtures.ts";
import { EVIDENCE_SQL, renderFencedWake, rpcWakeMessageIds, THREAD_EVIDENCE_SQL } from "./receipts.ts";
import { prefetchReceipts } from "./receipts-async.ts";

const { scratch } = useStewardSwitchFixtures();

test("webhook evidence uses existing index searches for both thread scopes", () => {
	const t3 = fakeT3(`${scratch()}/t3.sqlite`);
	try {
		const bound = "2026-10-01T00:00:00.000Z";
		const plan = (sql: string, ...bindings: string[]) =>
			t3.db
				.query<{ detail: string }, string[]>(`EXPLAIN QUERY PLAN ${sql}`)
				.all(bound, ...bindings)
				.map(({ detail }) => detail);
		expect(plan(EVIDENCE_SQL)).toEqual([
			expect.stringMatching(/SEARCH m USING INDEX .*message.*message_id>.*message_id</),
			expect.stringContaining("SEARCH r USING INDEX orchestration_v2_projection_runs_scheduled_prompt_idx"),
		]);
		expect(plan(THREAD_EVIDENCE_SQL, "thread")).toEqual([
			expect.stringMatching(/SEARCH m USING INDEX .*thread_id=/),
			expect.stringContaining("SEARCH r USING INDEX orchestration_v2_projection_runs_scheduled_prompt_idx"),
		]);
	} finally {
		t3.close();
	}
});

test("one worker batch preserves thread scope, each candidate window, and RPC receipts", async () => {
	const t3 = fakeT3(`${scratch()}/t3.sqlite`);
	const at = Date.parse("2026-10-01T12:00:00.000Z");
	const hour = 3600_000;
	try {
		t3.seedCompletedWake({
			threadId: "webhook",
			deliveryId: "webhook-wake",
			requestedAt: new Date(at - hour).toISOString(),
			completedAt: new Date(at).toISOString(),
		});
		const messageId = rpcWakeMessageIds("rpc-wake")[2];
		t3.addMessage({ messageId, threadId: "rpc", text: renderFencedWake("wake body", "rpc-wake") });
		t3.addRun({
			runId: "run-rpc",
			threadId: "rpc",
			status: "completed",
			userMessageId: messageId,
			requestedAt: new Date(at - 2 * hour).toISOString(),
			completedAt: new Date(at).toISOString(),
		});
		const webhook = { outboxId: 1, deliveryId: "webhook-wake", landedAt: at };
		const tooLate = { ...webhook, landedAt: at + 1 };
		const wrongThread = { ...webhook, threads: ["rpc"] };
		const scoped = { ...webhook, threads: ["rpc", "webhook"] };
		const rpc = { outboxId: 2, deliveryId: "rpc-wake", landedAt: at };
		const find = await prefetchReceipts(t3.path, [tooLate, wrongThread, scoped, webhook, rpc]);
		expect(find(tooLate)).toBeUndefined();
		expect(find(wrongThread)).toBeUndefined();
		expect(find(scoped)).toEqual({ outboxId: 1, runId: "run-webhook-wake", thread: "webhook", recordedAt: at });
		expect(find(webhook)).toEqual(find(scoped));
		expect(find(rpc)).toEqual({ outboxId: 2, runId: "run-rpc", thread: "rpc", recordedAt: at });
	} finally {
		t3.close();
	}
});
