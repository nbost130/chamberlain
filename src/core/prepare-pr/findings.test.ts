import { describe, expect, test } from "bun:test";
import { parseCheckOutput } from "../sweep/sweep-findings.ts";
import type { AxiParkedRun } from "./axi-parse.ts";
import { parkedKind, preparePrFindings } from "./findings.ts";
import { ONE_WAY_DOOR_URGENT_MS, OTHER_GATE_WAKE_MS, PREPARE_PR_REMINDER_MS } from "./thresholds.ts";

const run = (over: Partial<AxiParkedRun> = {}): AxiParkedRun => ({
	runId: "01TEST",
	branch: "feat/x",
	status: "running",
	head: "abc12345",
	gateStep: "gate.review.one-way-door",
	gateStatus: "awaiting_approval",
	parkedMs: ONE_WAY_DOOR_URGENT_MS + 1,
	...over,
});

describe("parkedKind", () => {
	test("one-way-door over 1m is urgent", () => {
		expect(parkedKind(run(), Date.now())).toBe("one-way-urgent");
		expect(parkedKind(run({ parkedMs: ONE_WAY_DOOR_URGENT_MS }), Date.now())).toBeNull();
	});
	test("other gates need 15m", () => {
		expect(parkedKind(run({ gateStep: "lint", parkedMs: OTHER_GATE_WAKE_MS }), Date.now())).toBeNull();
		expect(parkedKind(run({ gateStep: "gate.test.test-scope", parkedMs: OTHER_GATE_WAKE_MS + 1 }), Date.now())).toBe(
			"other-gate",
		);
	});
	test("fix_review is only urgent at a one-way-door step", () => {
		expect(parkedKind(run({ gateStatus: "fix_review" }), 0)).toBe("one-way-urgent");
	});
	test("not awaiting_approval yields nothing", () => {
		expect(parkedKind(run({ gateStatus: "completed" }), Date.now())).toBeNull();
	});
});

describe("preparePrFindings", () => {
	test.each(["review", "test", "ci"])("routes %s parked at fix_review only to other-gate after 15m", (gateStep) => {
		const parked = run({ gateStep, gateStatus: "fix_review", parkedMs: OTHER_GATE_WAKE_MS + 1 });
		const options = { repo: "my-repo", runs: [parked], nowMs: 0 };
		expect(parkedKind({ ...parked, parkedMs: OTHER_GATE_WAKE_MS }, 0)).toBeNull();
		expect(parkedKind(parked, 0)).toBe("other-gate");
		expect(preparePrFindings({ ...options, kinds: "one-way" })).toEqual([]);
		expect(preparePrFindings({ ...options, kinds: "other" })).toEqual([
			{
				dedupKey: `prepare-pr:01TEST:${gateStep}:fix_review:abc12345`,
				text: `my-repo branch feat/x runId 01TEST head abc12345 parked at ${gateStep} fix_review for 900s`,
				repeatIntervalMs: OTHER_GATE_WAKE_MS,
				subject: { kind: "run", id: "01TEST" },
			},
		]);
	});
	test("fix_review keeps a settled thread's linked run open", () => {
		const findings = preparePrFindings({
			repo: "my-repo",
			runs: [run({ status: "pending", gateStep: "review", gateStatus: "fix_review" })],
			nowMs: 0,
			links: [{ threadId: "thr-1", runId: "01TEST", repo: "my-repo", startedAt: 1, clearedAt: null }],
			settledThreadIds: new Set(["thr-1"]),
			kinds: "other",
		});
		expect(findings.map((f) => f.dedupKey)).toEqual(["prepare-pr:settled-mismatch:01TEST:review:fix_review:abc12345"]);
		expect(findings[0]?.text).toContain("still fix_review at review");
	});
	test("fix_review without parked age fails closed unless the DB supplies it", () => {
		const options = {
			repo: "my-repo",
			runs: [run({ gateStep: "ci", gateStatus: "fix_review", parkedMs: null })],
			nowMs: OTHER_GATE_WAKE_MS + 1,
		};
		expect(() => preparePrFindings(options)).toThrow(/fix_review without a parked age/);
		const findings = preparePrFindings({ ...options, parkedSinceByRun: new Map([["01TEST", 0]]) });
		expect(findings.map((f) => f.dedupKey)).toEqual(["prepare-pr:01TEST:ci:fix_review:abc12345"]);
	});
	test("emits urgent finding with a run-state dedup key and parseCheckOutput shape", () => {
		const f = preparePrFindings({ repo: "example-repo", runs: [run()], nowMs: Date.now() });
		expect(f).toHaveLength(1);
		expect(f[0]!.dedupKey).toBe("prepare-pr:01TEST:gate.review.one-way-door:awaiting_approval:abc12345");
		expect(f[0]!.text).toContain("[URGENT]");
		expect(f[0]!.text).toContain("gate.review.one-way-door");
		expect(f[0]!.text).toContain("awaiting_approval");
		expect(f[0]!.repeatIntervalMs).toBe(PREPARE_PR_REMINDER_MS);
		expect(f[0]!.subject).toEqual({ kind: "run", id: "01TEST" });
		expect(parseCheckOutput(JSON.stringify(f))).toEqual(f);
	});
	test("other gate is non-urgent text", () => {
		const f = preparePrFindings({
			repo: "example-repo",
			runs: [run({ gateStep: "lint", parkedMs: OTHER_GATE_WAKE_MS + 1000 })],
			nowMs: Date.now(),
		});
		expect(f[0]!.text).not.toContain("[URGENT]");
		expect(f[0]!.text).toContain("parked at lint");
	});
	test("settled mismatch when linked thread settled and run still open", () => {
		const f = preparePrFindings({
			repo: "example-repo",
			runs: [run({ gateStep: "lint", parkedMs: OTHER_GATE_WAKE_MS + 1 })],
			nowMs: Date.now(),
			links: [
				{
					threadId: "thr-1",
					runId: "01TEST",
					repo: "example-repo",
					startedAt: 1,
					clearedAt: null,
				},
			],
			settledThreadIds: new Set(["thr-1"]),
		});
		expect(f.map((x) => x.dedupKey).sort()).toEqual([
			"prepare-pr:01TEST:lint:awaiting_approval:abc12345",
			"prepare-pr:settled-mismatch:01TEST:lint:awaiting_approval:abc12345",
		]);
		expect(f.find((x) => x.dedupKey.includes("settled"))!.text).toContain("thr-1");
	});
	test("kinds one-way omits other-gate and mismatch; other omits one-way", () => {
		const nowMs = Date.now();
		const runs = [
			run({ runId: "OW", parkedMs: ONE_WAY_DOOR_URGENT_MS + 1 }),
			run({ runId: "OT", gateStep: "lint", parkedMs: OTHER_GATE_WAKE_MS + 1 }),
		];
		const links = [{ threadId: "thr-1", runId: "OT", repo: "example-repo", startedAt: 1, clearedAt: null }];
		const settled = new Set(["thr-1"]);
		expect(preparePrFindings({ repo: "example-repo", runs, nowMs, kinds: "one-way" }).map((f) => f.dedupKey)).toEqual([
			"prepare-pr:OW:gate.review.one-way-door:awaiting_approval:abc12345",
		]);
		expect(
			preparePrFindings({ repo: "example-repo", runs, nowMs, kinds: "other", links, settledThreadIds: settled }).map(
				(f) => f.dedupKey,
			),
		).toEqual([
			"prepare-pr:OT:lint:awaiting_approval:abc12345",
			"prepare-pr:settled-mismatch:OT:lint:awaiting_approval:abc12345",
		]);
	});
	test("awaiting_approval without parked age fails closed", () => {
		expect(() =>
			preparePrFindings({
				repo: "example-repo",
				runs: [run({ parkedMs: null })],
				nowMs: Date.now(),
			}),
		).toThrow(/without a parked age/);
	});
	test("top-level status awaiting_approval without gate fails closed (no silent clear)", () => {
		expect(() =>
			preparePrFindings({
				repo: "example-repo",
				runs: [run({ status: "awaiting_approval", gateStep: null, gateStatus: null, parkedMs: null })],
				nowMs: Date.now(),
			}),
		).toThrow(/complete gate/);
	});
});
