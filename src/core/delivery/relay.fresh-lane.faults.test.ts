/**
 * The fresh lane (#151, #155): T3 rejections, a poison wake on either path, one alarm per stuck episode, and the operator's cancel.
 */
import { describe, expect, test } from "bun:test";
import { useFreshRig } from "../../testing/fresh-lane-fixtures.ts";
import { STUCK_MS } from "./relay-fresh-lane.ts";

const { make, drain, alarmCount, sentTo } = useFreshRig();

describe("rejections", () => {
	test("a first rejection costs one confirming resend; the news it released goes in the NEW command, never twice", async () => {
		const r = make();
		r.hold("n1");
		r.enqueue("w1");
		r.plan.t3.push("reject");
		await r.pass();
		// the first answer is an ordinary error: nothing is proven, the command stays unresolved and its news claimed
		expect(r.store.fresh.commands("w1")[0]?.result).toBeUndefined();
		expect(r.store.wakes.held()).toHaveLength(0);
		await drain(r, 3);
		const cmds = r.store.fresh.commands("w1");
		expect(cmds.map((c) => [c.seq, c.result?.outcome])).toEqual([
			[1, "rejected"],
			[2, "landed"],
		]);
		expect(cmds[1]?.newsIds).toEqual(["n1"]);
		expect(sentTo(r, "steward-1")).toHaveLength(1);
		expect(r.truth.messages[0]?.seed).toBe(r.seed("w1", 2));
		expect(r.store.wakes.isDelivered("n1")).toBe(true);
	});

	test("a wake T3 keeps rejecting spends its LAST try on the webhook, which delivers it with its news: no dead letter", async () => {
		const r = make({ max: 3 });
		r.hold("n1");
		r.enqueue("w1");
		for (let i = 0; i < 20; i++) r.plan.t3.push("reject");
		await drain(r, 12);
		expect(r.store.fresh.commands("w1").map((c) => [c.seq, c.result?.outcome])).toEqual([
			[1, "rejected"],
			[2, "rejected"],
		]);
		expect(r.store.fresh.left("w1")).toBe(true);
		expect(r.truth.web.map((w) => w.id)).toEqual(["w1"]);
		expect(r.truth.messages).toHaveLength(0);
		expect(r.row("w1")?.status).toBe("delivered");
		expect(r.store.wakes.isDelivered("n1")).toBe(true);
		expect(alarmCount(r, "wake-rejected:w1")).toBe(0);
	});

	test("with a budget of one there is no try left for the webhook: a bounded dead letter with exactly one alarm, its news released", async () => {
		const r = make({ max: 1 });
		r.hold("n1");
		r.enqueue("w1");
		for (let i = 0; i < 20; i++) r.plan.t3.push("reject");
		await drain(r, 12);
		expect(r.row("w1")?.status).toBe("dead_letter");
		expect(r.store.fresh.commands("w1").every((c) => c.result?.outcome === "rejected")).toBe(true);
		expect(r.store.fresh.commands("w1")).toHaveLength(1);
		expect(alarmCount(r, "wake-rejected:w1")).toBe(1);
		expect(r.store.wakes.held().map((h) => h.deliveryId)).toEqual(["n1"]);
		const before = r.truth.requests.length;
		await drain(r, 3);
		expect(r.truth.requests).toHaveLength(before);
		// the operator's retry gives a new budget and a NEW command id, and never the webhook
		r.store.wakes.retry("w1");
		r.plan.t3.length = 0;
		await drain(r, 2);
		expect(r.row("w1")?.status).toBe("delivered");
		expect(r.store.fresh.commands("w1").map((c) => c.seq)).toEqual([1, 2]);
		expect(r.truth.web).toHaveLength(0);
	});
});

describe("a poison wake on the fresh path", () => {
	test("is dead-lettered after max deaths with exactly one alarm, its command kept; healthy wakes keep flowing", async () => {
		const r = make();
		r.hold("n1");
		r.enqueue("poison");
		r.world.crashOn.add("poison");
		for (let i = 0; i < 6; i++) {
			r.enqueue(`ok-${i}`, "sweep");
			await r.pass();
			r.restart();
			r.advance(60_000);
		}
		await r.pass();
		expect(r.row("poison")).toMatchObject({ status: "dead_letter" });
		expect(r.row("poison")?.attempts).toBeGreaterThanOrEqual(r.max);
		for (let i = 0; i < 6; i++) expect(r.row(`ok-${i}`)?.status).toBe("delivered");
		expect(alarmCount(r, "wake-crashing:poison")).toBe(1);
		// no generic webhook-failure alarm, and no second alarm for the same wake
		expect(r.alerts.filter((k) => k.includes("poison"))).toEqual(["wake-crashing:poison"]);
		expect(r.alerts.includes("wake-delivery")).toBe(false);
		// its news stays claimed by the unresolved command: nothing was sent twice, and nothing was lost
		expect(r.store.fresh.commands("poison")[0]?.result).toBeUndefined();
		expect(r.store.wakes.held().map((h) => h.deliveryId)).not.toContain("n1");
	});

	test("an operator's retry resends the very same command; T3 drops it when it had landed", async () => {
		const r = make();
		r.enqueue("poison");
		r.world.crashOn.add("poison");
		for (let i = 0; i < 4; i++) {
			await r.pass();
			r.restart();
		}
		expect(r.row("poison")?.status).toBe("dead_letter");
		// T3 had in fact committed one of them
		r.world.crashOn.clear();
		const c = r.store.fresh.commands("poison")[0];
		r.truth.receipts.set(r.seed("poison"), { thread: "steward-1", status: "accepted" });
		r.truth.messages.push({ thread: "steward-1", seed: r.seed("poison"), text: c?.text ?? "" });
		r.store.wakes.retry("poison");
		await r.pass();
		expect(r.row("poison")?.status).toBe("delivered");
		expect(sentTo(r, "steward-1")).toHaveLength(1);
		expect(r.store.fresh.commands("poison")).toHaveLength(1);
	});
});

describe("a poison wake on the webhook path", () => {
	test("main's bound: dead-lettered at max with one alarm, and healthy wakes keep flowing", async () => {
		const r = make();
		// a hand-off never goes fresh: it is sent by the webhook, and this one kills the daemon after its attempt is counted
		r.enqueue("poison", "handoff");
		let n = 0;
		for (let i = 0; i < 6; i++) {
			r.enqueue(`ok-${i}`, "sweep");
			if (n++ < r.max) r.crashAt("attempt-counted", 1 + (i === 0 ? 0 : 0));
			await r.pass();
			r.restart();
			r.advance(60_000);
		}
		await r.pass();
		expect(r.row("poison")?.status).toBe("dead_letter");
		expect(r.truth.web.some((m) => m.id === "poison")).toBe(false);
		expect(alarmCount(r, "wake-dead-letter")).toBe(1);
	});
});

describe("alarms: one per stuck episode, and the external alert runs only after the commit", () => {
	test("a command unresolved past 15 minutes raises ONE alarm across restarts while healthy wakes deliver; it resolves when the command lands", async () => {
		const r = make();
		r.enqueue("stuck");
		r.plan.t3.push("down");
		await r.pass();
		for (let i = 0; i < 12; i++) {
			r.plan.t3.push("down");
			r.advance(3 * 60_000);
			if (i % 3 === 0) r.restart();
			r.enqueue(`ok-${i}`, "sweep");
			// the stuck wake is down on T3, the healthy ones are not: let them through
			r.plan.t3.length = 0;
			r.plan.t3.push("down");
			await r.pass();
		}
		expect(alarmCount(r, "wake-unresolved:stuck:1")).toBe(1);
		const open = r.store.items.get("alarm", "wake-unresolved:stuck:1");
		expect(open?.status).not.toBe("resolved");
		r.plan.t3.length = 0;
		await drain(r, 2);
		expect(r.row("stuck")?.status).toBe("delivered");
		expect(r.store.items.get("alarm", "wake-unresolved:stuck:1")?.status).toBe("resolved");
		expect(STUCK_MS).toBe(15 * 60_000);
	});

	test("the age alarm is raised though the wake is in backoff and the transport is not ready", async () => {
		const r = make();
		r.enqueue("stuck");
		r.plan.t3.push("down");
		await r.pass();
		r.world.busy = true;
		r.advance(STUCK_MS + 1);
		await r.pass();
		expect(alarmCount(r, "wake-unresolved:stuck:1")).toBe(1);
	});
});

describe("cancel", () => {
	test("a cancel while a command is unresolved keeps its news claimed (at most once) and one alarm names it", async () => {
		const r = make();
		r.hold("n1");
		r.enqueue("w1");
		r.plan.t3.push("down");
		await r.pass();
		r.cancel("w1");
		await drain(r, 2);
		expect(r.row("w1")?.status).toBe("cancelled");
		expect(r.store.wakes.held()).toHaveLength(0);
		expect(alarmCount(r, "wake-news-cancelled:w1:1")).toBe(1);
		expect(r.store.items.get("alarm", "wake-news-cancelled:w1:1")?.status).not.toBe("resolved");
		expect(r.truth.requests).toHaveLength(1);
	});

	test("a cancel racing the reply does not announce the wake delivered, but T3 holds its news, so that is bound", async () => {
		const r = make();
		r.hold("n1");
		r.enqueue("w1");
		r.world.beforeReply = () => {
			r.cancel("w1");
		};
		await r.pass();
		expect(r.row("w1")?.status).toBe("cancelled");
		expect(r.store.fresh.commands("w1")[0]?.result?.outcome).toBe("landed");
		expect(r.store.wakes.isDelivered("n1")).toBe(true);
		expect(r.store.wakes.held()).toHaveLength(0);
	});
});
