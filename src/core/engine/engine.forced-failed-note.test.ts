/**
 * A forced failed wake (recovery could not retry) carries a note. When that fire ends without a wake, the note goes with it: it must
 * never stand in for the thread's next, unrelated failure, which goes through recovery as any failure does.
 */
import { expect, test } from "bun:test";
import { useCoreEngineExtraFixtures } from "../../testing/core-engine-extra-fixtures.ts";
import { createEngine } from "./engine.ts";

const { rig, thread, make } = useCoreEngineExtraFixtures(createEngine);

const FAILED = { latestRunId: "run-2", latestStatus: "failed", active: false, waiting: false };

test("a forced fire dropped because the thread is no longer failed leaves no note on its next failure", async () => {
	const r = rig();
	r.fake.emit({ kind: "state", thread: thread("work", "running", { latestRunId: "run-1" }) });
	await r.quiet();
	r.engine.watchers[0]!.forceFailedWake("work", "STALE NOTE");
	await r.quiet();
	expect(r.fake.wakes).toHaveLength(0);
	r.fake.threads.set("work", { look: FAILED });
	r.fake.emit({ kind: "state", thread: thread("work", "failed", { latestRunId: "run-2" }) });
	await r.until("the failure wake", () => r.fake.wakes.length === 1);
	expect(r.fake.wakes[0]!.message).not.toContain("STALE NOTE");
});

test("a forced fire dropped because freshness says wait leaves no note on its next failure", async () => {
	const r = rig();
	r.fake.threads.set("work", { look: { latestRunId: "run-1", latestStatus: "running", active: true, waiting: false } });
	r.fake.emit({ kind: "state", thread: thread("work", "running", { latestRunId: "run-1" }) });
	r.fake.emit({ kind: "state", thread: thread("work", "failed", { latestRunId: "run-1" }) });
	await r.quiet();
	r.engine.watchers[0]!.forceFailedWake("work", "STALE NOTE");
	await r.quiet();
	expect(r.fake.wakes).toHaveLength(0);
	r.fake.threads.set("work", { look: FAILED });
	r.fake.emit({ kind: "state", thread: thread("work", "running", { latestRunId: "run-2" }) });
	r.fake.emit({ kind: "state", thread: thread("work", "failed", { latestRunId: "run-2" }) });
	await r.until("the failure wake", () => r.fake.wakes.length === 1);
	expect(r.fake.wakes[0]!.message).not.toContain("STALE NOTE");
});

test("a forced fire held by a freshness read that throws keeps its note, and sends it once the read answers", async () => {
	const r = rig();
	r.fake.threads.set("work", { look: { latestRunId: "run-1", latestStatus: "running", active: true, waiting: false } });
	r.fake.emit({ kind: "state", thread: thread("work", "running", { latestRunId: "run-1" }) });
	r.fake.emit({ kind: "state", thread: thread("work", "failed", { latestRunId: "run-1" }) });
	await r.quiet();
	let calls = 0;
	r.fake.inspect!.look = async () => {
		if (calls++ < 2) throw Error("offline");
		return { latestRunId: "run-1", latestStatus: "failed", active: false, waiting: false };
	};
	r.engine.watchers[0]!.forceFailedWake("work", "FORCED NOTE");
	await r.until("the forced wake", () => r.fake.wakes.length === 1);
	expect(r.events.filter((e) => e.event === "read-failed" && e.what === "failure freshness")).toHaveLength(2);
	expect(r.fake.wakes[0]!.message).toContain("FORCED NOTE");
});

test("after a dropped forced fire, the thread's next failure goes through recovery, not the stale note", async () => {
	const x = make();
	x.fake.emit({ kind: "state", thread: thread("t1", "running", { latestRunId: "run-0" }) });
	await x.quiet();
	x.engine.watchers[0]!.forceFailedWake("t1", "STALE NOTE");
	await x.quiet();
	x.failRun("t1", "run-1", {
		runId: "run-1",
		class: "provider_error",
		code: "api_error_403",
		message: "Failed to authenticate. API Error: 403 Attention Required! | Cloudflare",
	});
	await x.until("the wake", () => x.fake.wakes.length === 1);
	expect(x.fake.wakes[0]!.message).toContain("not retried automatically: a 403 / Cloudflare block");
	expect(x.fake.wakes[0]!.message).not.toContain("STALE NOTE");
});
