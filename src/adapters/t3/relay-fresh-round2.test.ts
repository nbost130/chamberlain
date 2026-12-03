/**
 * The findings of fix round 2 of #156, as schedules on the real relay and a real SQLite outbox (fresh-relay-rig.ts), judged by the rig's ground truth.
 * The randomized model (relay-fresh-model.test.ts) runs the same cases at random.
 */
import { afterEach, expect, test } from "bun:test";
import { type FreshRig, freshRig } from "../../testing/fresh-relay-rig.ts";
import { LANDING_GRACE_MS } from "./fresh-wake.ts";

const STEP = 30_001;
let rig: FreshRig | undefined;
const make = (max = 3) => {
	rig = freshRig({ max });
	return rig;
};
afterEach(() => rig?.close());

async function drain(r: FreshRig, id: string, passes = 14, by = STEP) {
	for (let i = 0; i < passes && r.row(id)?.status === "pending"; i++) {
		await r.pass();
		r.advance(by);
	}
}
const reached = (r: FreshRig, text: string) =>
	new Set([
		...r.truth.rpc.filter((m) => m.text.includes(text)).map((m) => m.id),
		...r.truth.web.filter((m) => m.text.includes(text)).map((m) => m.id),
	]).size;

test("#156-r2-1: three attempts in a row that die before their send began make a poison wake: dead-lettered with its own alarm, once, and healthy wakes go", async () => {
	const r = make();
	r.enqueue("poison");
	for (let i = 0; i < 3; i++) {
		r.crashAt("attempt-counted");
		await r.pass();
		r.restart();
	}
	r.enqueue("healthy");
	await drain(r, "poison");
	await drain(r, "healthy");
	expect(r.row("poison")).toMatchObject({ status: "dead_letter" });
	expect(r.truth.started.get("poison") ?? 0).toBe(0);
	expect(r.row("healthy")).toMatchObject({ status: "delivered" });
	expect(r.alarms.filter((k) => k.startsWith("wake-crashing:"))).toEqual(["wake-crashing:poison"]);
	expect(r.alarms.filter((k) => k.startsWith("wake-dead-letter"))).toEqual([]);
});

test("#156-r2-1: two such crashes in a row are not poison: the wake goes on the next start", async () => {
	const r = make();
	r.enqueue("w");
	for (let i = 0; i < 2; i++) {
		r.crashAt("attempt-counted");
		await r.pass();
		r.restart();
	}
	await drain(r, "w");
	expect(r.row("w")).toMatchObject({ status: "delivered" });
	expect(r.alarms.some((k) => k.startsWith("wake-crashing:"))).toBe(false);
});

test("#156-r2-2: a transport that throws before its request is begun is refunded like a crash, never dead-lettered with zero sends", async () => {
	const r = make(1);
	r.enqueue("w");
	r.plan.rpc.push("throw", "throw");
	await drain(r, "w", 2);
	expect(r.row("w")).toMatchObject({ status: "pending", attempts: 0 });
	expect(r.truth.started.get("w") ?? 0).toBe(0);
	await drain(r, "w");
	expect(r.row("w")).toMatchObject({ status: "delivered" });
});

test("#156-r2-2: a transport that always throws makes a poison wake after three, not an endless loop", async () => {
	const r = make();
	r.enqueue("w");
	r.plan.rpc.push("throw", "throw", "throw", "throw", "throw");
	await drain(r, "w", 20);
	expect(r.row("w")).toMatchObject({ status: "dead_letter" });
	expect(r.alarms.filter((k) => k.startsWith("wake-crashing:"))).toHaveLength(1);
});

test("#156-r2-3: a final-attempt timeout whose receipt shows up after the grace is never dead-lettered, and its news goes out once", async () => {
	const r = make(1);
	r.hold("n1");
	r.enqueue("a");
	r.world.lagMs = 5 * 60_000;
	r.plan.rpc.push("lost");
	await r.pass();
	r.advance(LANDING_GRACE_MS + STEP);
	for (let i = 0; i < 4; i++) {
		await r.pass();
		r.advance(STEP);
	}
	r.world.lagMs = 0;
	await drain(r, "a");
	expect(r.row("a")).toMatchObject({ status: "delivered" });
	expect(reached(r, "news text n1")).toBe(1);
	expect(r.store.wakes.isDelivered("n1")).toBe(true);
});

test("#156-r2-3: the repeat of a send whose receipt is late carries exactly what the first carried: news that arrived since is not lost to T3's dedup", async () => {
	const r = make();
	r.world.busy = true; // the Steward is busy: held news is not composed on its own, it rides in the immediate wake
	r.hold("n1");
	r.enqueue("a");
	r.world.lagMs = 5 * 60_000;
	r.plan.rpc.push("lost");
	await r.pass();
	r.hold("n2");
	r.advance(LANDING_GRACE_MS + STEP);
	for (let i = 0; i < 4; i++) {
		await r.pass();
		r.advance(STEP);
	}
	r.world.lagMs = 0;
	r.world.busy = false;
	r.enqueue("b");
	for (let i = 0; i < 8; i++) {
		await r.pass();
		r.advance(STEP);
	}
	expect(r.row("a")).toMatchObject({ status: "delivered" });
	expect(reached(r, "news text n1")).toBe(1);
	expect(reached(r, "news text n2")).toBe(1);
	expect(r.store.wakes.isDelivered("n2")).toBe(true);
});

test("#156-r2-3: a started send whose record cannot be read is never dead-lettered however long it waits, and raises one alarm", async () => {
	const r = make(1);
	r.enqueue("a");
	r.plan.rpc.push("timeout");
	await r.pass();
	r.world.partitioned = true;
	for (let i = 0; i < 20; i++) {
		r.advance(5 * 60_000);
		await r.pass();
	}
	expect(r.row("a")).toMatchObject({ status: "pending" });
	expect(r.alarms.filter((k) => k === "wake-held:a")).toHaveLength(1);
});

test("#156-r2-4: cancelling a wake whose send never reached T3 releases the news it carried: it goes in the next wake, once", async () => {
	const r = make();
	r.hold("n1");
	r.enqueue("a");
	r.plan.rpc.push("timeout");
	await r.pass();
	expect(r.row("a")).toMatchObject({ status: "pending" });
	r.cancel("a");
	r.advance(LANDING_GRACE_MS + STEP);
	r.enqueue("b");
	for (let i = 0; i < 8; i++) {
		await r.pass();
		r.advance(STEP);
	}
	expect(r.row("b")).toMatchObject({ status: "delivered" });
	expect(reached(r, "news text n1")).toBe(1);
	expect(r.store.wakes.held()).toEqual([]);
});

test("#156-r2-4: cancelling a wake whose send did land binds its news delivered: never sent again", async () => {
	const r = make();
	r.hold("n1");
	r.enqueue("a");
	r.plan.rpc.push("lost");
	await r.pass();
	r.cancel("a");
	r.enqueue("b");
	for (let i = 0; i < 8; i++) {
		await r.pass();
		r.advance(STEP);
	}
	expect(reached(r, "news text n1")).toBe(1);
	expect(r.store.wakes.isDelivered("n1")).toBe(true);
	expect(r.store.wakes.held()).toEqual([]);
});

test("#156-r2-5: a stuck preflight raises one alarm per wake per episode: a busy one with healthy wakes mixed in, an auth failure however often it is tried", async () => {
	const r = make();
	r.world.notReady.set("busy", "busy");
	r.world.notReady.set("auth", "auth");
	r.enqueue("busy");
	r.enqueue("auth");
	for (let i = 0; i < 30; i++) {
		r.enqueue(`ok${i}`, "sweep");
		await r.pass();
		r.advance(60_000);
	}
	const raised = (k: string) => r.alarms.filter((a) => a === k).length;
	expect(raised("wake-preflight:busy")).toBe(1);
	expect(raised("wake-preflight:auth")).toBe(1);
	expect(r.alarms.filter((a) => a.startsWith("wake-preflight:ok"))).toEqual([]);
	expect(r.row("ok29")).toMatchObject({ status: "delivered" });
});

test("#156-r2-5: a new episode (the wake is ready, then not again) raises a new alarm", async () => {
	const r = make();
	r.world.notReady.set("w", "auth");
	r.enqueue("w");
	await r.pass();
	r.world.notReady.delete("w");
	r.plan.rpc.push("timeout");
	r.advance(STEP);
	await r.pass();
	r.world.notReady.set("w", "auth");
	r.advance(STEP * 3);
	await r.pass();
	expect(r.alarms.filter((a) => a === "wake-preflight:w")).toHaveLength(2);
});

test("#156-r2-6: an alarm sink that is down neither loses the alarm nor repeats it: the flag is committed with the alarm, or not at all", async () => {
	const r = make(1);
	r.enqueue("a");
	r.plan.rpc.push("timeout");
	await r.pass();
	r.world.partitioned = true;
	r.world.alarmDown = true;
	for (let i = 0; i < 6; i++) {
		r.advance(5 * 60_000);
		await r.pass();
	}
	expect(r.alarms.filter((k) => k === "wake-held:a")).toHaveLength(0);
	r.world.alarmDown = false;
	for (let i = 0; i < 4; i++) {
		r.advance(5 * 60_000);
		await r.pass();
	}
	expect(r.alarms.filter((k) => k === "wake-held:a")).toHaveLength(1);
});
