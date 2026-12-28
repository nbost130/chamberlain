import { expect, test } from "bun:test";
import { runPiped } from "../../core/llm/spawn.ts";
import { useStewardSwitchFixtures } from "../../testing/steward-switch-fixtures.ts";
import { fakeT3 } from "../../testing/steward-switch-t3-fixtures.ts";
import { EVIDENCE_SQL, renderFencedWake, rpcWakeMessageIds, THREAD_EVIDENCE_SQL } from "./receipts.ts";
import { prefetchReceipts, recoverStewardWithReceipts } from "./receipts-async.ts";

const { scratch, confWorld, memStoreSeeded } = useStewardSwitchFixtures();

test("startup uses both adoption timestamps to look up a delivered wake", async () => {
	const { conf, stewardThread } = confWorld();
	const createdAt = Date.parse("2026-10-01T12:00:00.000Z");
	const finishedAt = createdAt + 10;
	const store = memStoreSeeded(conf, createdAt);
	try {
		const deliveryId = "startup-wake";
		store.wakes.enqueue({ deliveryId, message: "Wake body", queuedAt: createdAt });
		const outboxId = store.wakes.find(deliveryId)!.id;
		store.wakes.finish(outboxId, "delivered", finishedAt);
		const runId = "startup-run";
		const hits = [null, { outboxId, runId, thread: stewardThread, recordedAt: finishedAt }];
		await recoverStewardWithReceipts(
			{ store, conf, log: () => {}, now: finishedAt + 1 },
			"fixture.sqlite",
			(dbPath, candidates) =>
				prefetchReceipts(dbPath, candidates, async (_argv, stdin) => {
					expect(JSON.parse(stdin)).toEqual({
						dbPath,
						candidates: [
							{ outboxId, deliveryId, landedAt: createdAt },
							{ outboxId, deliveryId, landedAt: finishedAt },
						],
					});
					return { code: 0, stdout: JSON.stringify(hits) };
				}),
		);
		expect(store.steward.ledger(outboxId)?.origin).toBe("adopted");
		expect(store.steward.receiptFor(outboxId)).toMatchObject({ runId, recordedAt: finishedAt });
	} finally {
		store.close();
	}
});

test("receipt prefetch rejects on a non-zero exit or a worker deadline", async () => {
	const candidates = [{ outboxId: 1, deliveryId: "wake", landedAt: 0 }];
	await expect(
		prefetchReceipts("fixture.sqlite", candidates, (_argv, stdin, timeoutMs) =>
			runPiped([process.execPath, "-e", "await Bun.stdin.text(); process.exit(7)"], stdin, timeoutMs),
		),
	).rejects.toThrow("T3 receipt lookup worker failed");
	await expect(
		prefetchReceipts("fixture.sqlite", candidates, (_argv, stdin) =>
			runPiped([process.execPath, "-e", "await Bun.stdin.text(); await Bun.sleep(30_000)"], stdin, 150),
		),
	).rejects.toThrow("T3 receipt lookup was interrupted");
});

test("startup logs a failed lookup and finishes recovery with receipts unseen", async () => {
	const { conf } = confWorld();
	const now = Date.parse("2026-10-01T12:00:00.000Z");
	const store = memStoreSeeded(conf, now);
	const events: Record<string, Record<string, unknown> | undefined> = {};
	try {
		store.wakes.enqueue({ deliveryId: "startup-failure", message: "Wake body", queuedAt: now });
		const outboxId = store.wakes.find("startup-failure")!.id;
		store.wakes.finish(outboxId, "delivered", now);
		await recoverStewardWithReceipts(
			{
				store,
				conf,
				log: (event, data) => {
					events[event] = data;
				},
				now,
			},
			"fixture.sqlite",
			async () => {
				throw Error("details from the subprocess");
			},
		);
		expect(events["steward-pass-error"]).toEqual({ error: "startup receipt lookup failed" });
		expect(events["steward-recovered"]).toMatchObject({ adopted: 1, receipts: 0 });
		expect(store.steward.ledger(outboxId)?.origin).toBe("adopted");
		expect(store.steward.receiptFor(outboxId)).toBeUndefined();
	} finally {
		store.close();
	}
});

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
			expect.stringContaining("SCAN r USING INDEX orchestration_v2_projection_runs_scheduled_prompt_idx"),
			expect.stringMatching(/SEARCH m USING INDEX .*message.*\(message_id=\?\)/),
		]);
		expect(plan(THREAD_EVIDENCE_SQL, "thread")).toEqual([
			expect.stringContaining("SEARCH r USING INDEX orchestration_v2_projection_runs_scheduled_prompt_idx"),
			expect.stringMatching(/SEARCH m USING INDEX .*message.*\(message_id=\?\)/),
		]);
	} finally {
		t3.close();
	}
});

test("a busy thread keeps the earliest eligible receipt and skips unreadable projection rows", async () => {
	const t3 = fakeT3(`${scratch()}/t3.sqlite`);
	const at = Date.parse("2026-10-01T12:00:00.000Z");
	try {
		const syntheticRows = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 18000)";
		t3.db.exec(`
			${syntheticRows}
			INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, role, payload_json)
			SELECT 'scheduled-task-message:noise:' || i, 'busy', 'user', '{"scheduledTaskId":"noise"}' FROM n;
			${syntheticRows}
			INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, status, payload_json, requested_at)
			SELECT 'noise-' || i, 'busy', 'completed',
				json_object('userMessageId', 'scheduled-task-message:noise:' || i), '2026-10-01T12:00:00.000Z' FROM n;
		`);
		for (const [suffix, completedAt] of [
			["a", at + 1],
			["bad-time", at + 2],
			["z", at],
		] as const) {
			t3.seedCompletedWake({
				threadId: "busy",
				deliveryId: "wanted",
				runId: `run-${suffix}`,
				messageId: `scheduled-task-message:task:webhook:delivery:${suffix}`,
				requestedAt: new Date(at).toISOString(),
				completedAt: new Date(completedAt).toISOString(),
			});
		}
		t3.db.run(
			"UPDATE orchestration_v2_projection_runs SET payload_json = json_set(payload_json, '$.completedAt', 1970) WHERE run_id = ?",
			["run-bad-time"],
		);
		const unreadable = t3.seedCompletedWake({ threadId: "broken", deliveryId: "unreadable" });
		t3.db.run("UPDATE orchestration_v2_projection_messages SET payload_json = ? WHERE message_id = ?", [
			"malformed JSON",
			unreadable.messageId,
		]);
		const mistyped = t3.seedCompletedWake({ threadId: "broken", deliveryId: "mistyped" });
		t3.db.run("UPDATE orchestration_v2_projection_messages SET payload_json = ? WHERE message_id = ?", [
			JSON.stringify({ text: 42, scheduledTaskId: "task-mistyped" }),
			mistyped.messageId,
		]);
		const wanted = { outboxId: 1, deliveryId: "wanted", landedAt: at };
		const broken = { outboxId: 2, deliveryId: "unreadable", landedAt: Date.now(), threads: ["broken"] };
		const scoped = { ...wanted, threads: ["busy"] };
		const find = await prefetchReceipts(t3.path, [broken, wanted, scoped]);
		expect(find(broken)).toBeUndefined();
		expect(find(wanted)).toEqual({ outboxId: 1, runId: "run-z", thread: "busy", recordedAt: at });
		expect(find(scoped)).toEqual(find(wanted));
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
		const [badMessageId, , messageId] = rpcWakeMessageIds("rpc-wake");
		t3.addMessage({ messageId, threadId: "rpc", text: renderFencedWake("wake body", "rpc-wake") });
		t3.addRun({
			runId: "run-rpc",
			threadId: "rpc",
			status: "completed",
			userMessageId: messageId,
			requestedAt: new Date(at - 2 * hour).toISOString(),
			completedAt: new Date(at).toISOString(),
		});
		t3.db.run(
			"INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, role, payload_json) VALUES (?, ?, ?, ?)",
			[badMessageId, "rpc", "user", JSON.stringify({ text: 42 })],
		);
		t3.addRun({
			runId: "run-rpc-mistyped",
			threadId: "rpc",
			status: "completed",
			userMessageId: badMessageId,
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
