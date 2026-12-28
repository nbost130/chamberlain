/**
 * The startup guard of the fresh lane (#151, fix round 2; src/core/delivery/fresh-start.ts). There is no mode flip while the daemon runs. A daemon restarted
 * in another mode than it died in, with a wake in flight under the old one, REFUSES to start, writes nothing, and says how to settle it by hand. The rig
 * boots exactly as the daemon does: the guard first, and a refused start leaves the old mode up.
 */
import { describe, expect, test } from "bun:test";
import { useFreshRig } from "../../testing/fresh-lane-fixtures.ts";
import type { FreshRig } from "../../testing/fresh-relay-rig.ts";
import { checkFreshStart } from "./fresh-start.ts";

const { make, drain, alarmCount } = useFreshRig();

test.each(["off", "every-wake"] as const)(
	"held items survive webhook acceptance and a crash without being sent twice (initially %s)",
	async (policy) => {
		const r = make({ policy });
		r.world.noCommands = true;
		r.world.busy = true;
		r.hold("held-item");
		r.enqueue("carrier");
		r.crashAt("accepted");
		await r.pass();
		expect(r.truth.web[0]?.text).toContain("news text held-item");
		if (policy === "off") r.cancel("carrier");
		r.world.policy = "every-wake";
		r.world.noCommands = false;
		r.world.busy = false;
		r.restart();
		r.enqueue("next-wake");
		await drain(r, 3);
		expect(r.refusals).toEqual([]);
		expect(r.row("next-wake")?.status).toBe("delivered");
		expect(r.store.fresh.webhookClaims()).toMatchObject([{ item: "held-item", wake: "carrier" }]);
		expect(r.alerts.filter((k) => k.startsWith("wake-news-unconfirmed:carrier:"))).toHaveLength(1);
		expect(r.truth.messages.some(({ text }) => text.includes("news text held-item"))).toBe(false);
		expect(r.truth.web.filter(({ text }) => text.includes("news text held-item"))).toHaveLength(1);
	},
);

test("cancelling after a lost RPC reply allows off without releasing its held items", async () => {
	const r = make();
	r.world.busy = true;
	r.hold("held-item");
	r.enqueue("carrier");
	r.plan.t3.push("lost");
	await r.pass();
	expect(r.truth.messages[0]?.text).toContain("news text held-item");
	r.cancel("carrier");
	r.world.policy = "off";
	r.world.busy = false;
	r.restart();
	r.enqueue("next-wake");
	await drain(r, 3);
	expect(r.refusals).toEqual([]);
	expect(r.row("next-wake")?.status).toBe("delivered");
	expect(r.truth.web.some(({ text }) => text.includes("news text held-item"))).toBe(false);
	expect(r.truth.requests).toHaveLength(1);
	// The switch came before any pass in the on mode could name the reserved item: the off relay does, once, across restarts.
	r.restart();
	await drain(r, 2);
	expect(alarmCount(r, "wake-news-cancelled:carrier:1")).toBe(1);
});

describe.each(["off", "every-wake"] as const)("news in a webhook attempt nobody confirmed (%s)", (policy) => {
	test.each(["delivered", "dead_letter", "cancelled"] as const)(
		"stays reserved and is named in one alarm when its carrier ends %s, not while it is pending",
		async (end) => {
			const r = make({ policy, max: 2 });
			r.world.noCommands = true;
			r.hold("held-item");
			r.enqueue("carrier");
			r.plan.web.push("fail", end === "delivered" ? "ok" : "fail");
			const named = () => r.alerts.filter((k) => k.startsWith("wake-news-unconfirmed:carrier:"));
			await r.pass();
			await r.pass();
			expect(named()).toEqual([]);
			if (end === "cancelled") r.cancel("carrier");
			await drain(r, 3);
			r.restart();
			await drain(r, 2);
			expect(r.row("carrier")?.status).toBe(end);
			expect(named()).toHaveLength(1);
			expect(r.store.wakes.held()).toEqual([]);
			expect(r.truth.web.some(({ text }) => text.includes("news text held-item"))).toBe(false);
		},
	);

	test("a refused attempt leaves nothing reserved and raises nothing", async () => {
		const r = make({ policy });
		r.world.noCommands = true;
		r.hold("held-item");
		r.enqueue("carrier");
		r.plan.web.push("refused");
		await drain(r, 3);
		expect(r.store.wakes.isDelivered("held-item")).toBe(true);
		expect(r.store.fresh.webhookClaims()).toEqual([]);
		expect(r.alerts.filter((k) => k.startsWith("wake-news-"))).toEqual([]);
	});
});

/** Everything the database holds that a start could change. */
const dump = (r: FreshRig) =>
	JSON.stringify({
		outbox: r.store.wakes.rows("all"),
		held: r.store.wakes.held(),
		commands: r.store.wakes.rows("all").flatMap((w) => r.store.fresh.commands(w.deliveryId)),
		unresolved: r.store.fresh.unresolved(),
		state: r.store.state.keys("").map((k) => [k, r.store.state.get(k)]),
		items: r.store.items.list(),
	});

describe("turning freshContext off is refused while a command has no answer", () => {
	test("the start is refused with the exact commands, nothing is written, and the lane goes on resending that very command", async () => {
		const r = make();
		r.enqueue("w1");
		r.plan.t3.push("lost");
		await r.pass();
		const before = dump(r);
		const why = checkFreshStart(r.store, "off");
		expect(why?.summary).toContain("w1");
		expect(why?.summary).toContain("fresh-check off");
		expect(why?.summary).toContain("cancel <id>");
		r.world.policy = "off";
		r.restart();
		expect(r.refusals).toHaveLength(1);
		expect(String(r.world.policy)).toBe("every-wake");
		expect(dump(r)).toBe(before);
		await drain(r, 2);
		expect(r.truth.messages).toHaveLength(1);
		expect(r.truth.web).toHaveLength(0);
		expect(r.row("w1")?.status).toBe("delivered");
		// once the command is answered, off is allowed, and it is then main's own relay
		r.world.policy = "off";
		r.restart();
		expect(r.refusals).toHaveLength(1);
		expect(r.store.state.get("fresh-mode")).toBeUndefined();
	});
});

describe("turning freshContext on is refused while a webhook or legacy wake is unsettled", () => {
	test("a wake the webhook has been tried on refuses it, writes nothing, and names the checks; settled, the start goes through", async () => {
		const r = make({ policy: "off" });
		r.enqueue("w1");
		r.plan.web.push("fail");
		await r.pass();
		expect(r.row("w1")).toMatchObject({ status: "pending", attempts: 1 });
		const before = dump(r);
		const why = checkFreshStart(r.store, "every-wake");
		expect(why?.summary).toContain("w1");
		expect(why?.summary).toContain("fresh-check on");
		expect(why?.summary).toContain("wakes");
		r.world.policy = "every-wake";
		r.restart();
		expect(r.refusals).toHaveLength(1);
		expect(String(r.world.policy)).toBe("off");
		expect(dump(r)).toBe(before);
		await drain(r, 2);
		expect(r.row("w1")?.status).toBe("delivered");
		r.world.policy = "every-wake";
		r.restart();
		expect(r.refusals).toHaveLength(1);
		expect(r.store.state.get("fresh-mode")).toBe("on");
		r.enqueue("w2");
		await r.pass();
		expect(r.truth.messages).toHaveLength(1);
	});

	test("a wake an earlier build sent over RPC (its transport record, an attempt behind it) refuses it until it is cancelled", async () => {
		const r = make({ policy: "off" });
		r.enqueue("legacy");
		r.store.wakes.beginAttempt(r.row("legacy")?.id as number, 5_000);
		r.store.state.set("t3:wake-transport:legacy", { via: "rpc", at: 1, dispatchedAt: 2, thread: "steward-1" });
		r.world.policy = "every-wake";
		r.restart();
		expect(r.refusals).toHaveLength(1);
		expect(String(r.world.policy)).toBe("off");
		r.cancel("legacy");
		r.world.policy = "every-wake";
		r.restart();
		expect(r.refusals).toHaveLength(1);
		expect(String(r.world.policy)).toBe("every-wake");
	});

	test("a wake never tried does not refuse it", () => {
		const r = make({ policy: "off" });
		r.enqueue("fresh-one");
		expect(checkFreshStart(r.store, "every-wake")).toBeUndefined();
	});
});

describe("the review's repro: rejection confirmed, restart off, SIGKILL after the webhook accepted, restart on", () => {
	test("the last restart is refused, so the wake and its news never go over RPC as well; settled by hand, the start goes through", async () => {
		const r = make();
		r.hold("n1");
		r.enqueue("w1");
		r.plan.t3.push("reject");
		await r.pass();
		r.advance(16 * 60_000);
		await r.pass();
		expect(r.store.fresh.commands("w1")[0]?.result?.outcome).toBe("rejected");
		// off is allowed: nothing is unanswered. The webhook accepts the wake and its news, and the daemon is killed.
		r.world.policy = "off";
		r.restart();
		expect(r.refusals).toEqual([]);
		r.advance(60_000);
		r.crashAt("accepted");
		await drain(r, 1);
		expect(r.truth.web.map((w) => w.id)).toEqual(["w1"]);
		// on again: refused, with the wake unsettled
		r.world.policy = "every-wake";
		r.restart();
		expect(r.refusals).toHaveLength(1);
		expect(String(r.world.policy)).toBe("off");
		await drain(r, 3);
		expect(r.row("w1")?.status).toBe("delivered");
		expect(r.truth.messages).toHaveLength(0);
		expect(new Set(r.truth.web.map((w) => w.id))).toEqual(new Set(["w1"]));
		// now settled
		r.world.policy = "every-wake";
		r.restart();
		expect(r.refusals).toHaveLength(1);
		expect(String(r.world.policy)).toBe("every-wake");
	});
});

describe("a clean start in each mode is unchanged, and a restart in the same mode is never refused", () => {
	test("a fresh database starts on and off; on to on with a command unanswered and a wake handed to the webhook; off to off", async () => {
		const on = make();
		expect(on.refusals).toEqual([]);
		expect(on.store.state.get("fresh-mode")).toBe("on");
		on.enqueue("w1");
		on.plan.t3.push("lost");
		await on.pass();
		on.enqueue("w2");
		on.plan.t3.push("reject");
		await on.pass();
		// w2 was rejected; no command can be made now, so the lane hands it to the webhook, which accepts it, and the daemon is killed: unsettled, by the rule
		on.advance(16 * 60_000);
		await on.pass();
		on.world.noCommands = true;
		on.advance(60_000);
		on.crashAt("accepted");
		await drain(on, 1);
		on.world.noCommands = false;
		on.restart();
		on.restart();
		expect(on.refusals).toEqual([]);
		const off = make({ policy: "off" });
		off.enqueue("w1");
		await off.pass();
		off.restart();
		expect(off.refusals).toEqual([]);
		expect(off.store.state.get("fresh-mode")).toBeUndefined();
		expect(off.store.state.keys("fresh")).toEqual([]);
	});
});
