import { expect, test } from "bun:test";
import { useCoreEngineFixtures } from "../../testing/core-engine-fixtures.ts";
import { createEngine } from "./engine.ts";
import { failureFreshness } from "./failure-freshness.ts";

const { rig, thread } = useCoreEngineFixtures(createEngine);

test("a delayed Claude failure after Grok recovered produces no wake; a new real failure still wakes", async () => {
	const r = rig();
	r.fake.threads.set("work", {
		look: { latestRunId: "grok-success", latestStatus: "completed", active: false, waiting: false },
	});
	r.fake.emit({ kind: "state", thread: thread("work", "failed", { latestRunId: "claude-old" }) });
	await r.quiet();
	expect(r.fake.wakes).toHaveLength(0);
	r.fake.threads.set("work", {
		look: { latestRunId: "grok-failed", latestStatus: "failed", active: false, waiting: false },
	});
	r.fake.emit({ kind: "state", thread: thread("work", "running", { latestRunId: "grok-failed" }) });
	r.fake.emit({ kind: "state", thread: thread("work", "failed", { latestRunId: "grok-failed" }) });
	await r.until("new failure wake", () => r.fake.wakes.length === 1);
});

test("active recovery and unreadable source hold failure work instead of claiming recovery", async () => {
	const r = rig();
	r.fake.threads.set("work", { look: { latestRunId: "grok", latestStatus: "running", active: true, waiting: false } });
	expect(await failureFreshness(r.fake.inspect, "work")).toBe("wait");
	const inspect = {
		...r.fake.inspect!,
		look: async () => {
			throw Error("offline");
		},
	};
	expect(await failureFreshness(inspect, "work")).toBe("wait");
});

/** The fake's look throws `fails` times, then answers with `then`. */
function flakyLook(r: ReturnType<typeof rig>, fails: number, then: Record<string, unknown>) {
	let calls = 0;
	r.fake.inspect!.look = async () => {
		if (calls++ < fails) throw Error("offline");
		return then as never;
	};
	return () => calls;
}

test.each([1, 4])(
	"a failure whose freshness read throws %i time(s) is held, and wakes once when a read shows it still failed",
	async (fails) => {
		const r = rig();
		const calls = flakyLook(r, fails, {
			latestRunId: "run-1",
			latestStatus: "failed",
			active: false,
			waiting: false,
		});
		r.fake.emit({ kind: "state", thread: thread("work", "running", { latestRunId: "run-1" }) });
		r.fake.emit({ kind: "state", thread: thread("work", "failed", { latestRunId: "run-1" }) });
		await r.until("the failure wake", () => r.fake.wakes.length === 1);
		expect(calls()).toBeGreaterThan(fails);
		expect(r.events.filter((e) => e.event === "read-failed" && e.what === "failure freshness")).toHaveLength(fails);
		await r.quiet(200);
		expect(r.fake.wakes).toHaveLength(1);
	},
);

test.each([
	["completed", { latestRunId: "run-2", latestStatus: "completed", active: false, waiting: false }],
	["active again", { latestRunId: "run-2", latestStatus: "running", active: true, waiting: false }],
])("a held failure whose read then shows the thread %s produces no wake", async (_what, look) => {
	const r = rig();
	const calls = flakyLook(r, 3, look);
	r.fake.emit({ kind: "state", thread: thread("work", "running", { latestRunId: "run-1" }) });
	r.fake.emit({ kind: "state", thread: thread("work", "failed", { latestRunId: "run-1" }) });
	await r.until("a read that answers", () => calls() > 3);
	await r.quiet(200);
	expect(r.fake.wakes).toHaveLength(0);
	expect(calls()).toBe(4);
});
