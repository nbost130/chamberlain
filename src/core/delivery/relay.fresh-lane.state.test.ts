/**
 * The fresh lane (#151, #155): the claim on the news, finishing commands with the policy off, and the legacy transport records of #152 and #154.
 */
import { describe, expect, test } from "bun:test";
import { useFreshRig } from "../../testing/fresh-lane-fixtures.ts";
import type { FreshRig } from "../../testing/fresh-relay-rig.ts";
import { LEGACY_KEY, legacyKeys } from "./relay-fresh-legacy.ts";

const { make, drain, alarmCount } = useFreshRig();

describe("the claim on the news", () => {
	test("while a command is unresolved no read of the held news sees its items, and the composition of other news leaves them out", async () => {
		const r = make();
		r.hold("n1");
		r.enqueue("w1");
		r.plan.t3.push("down");
		await r.pass();
		expect(r.store.wakes.held()).toHaveLength(0);
		r.store.wakes.hold({ deliveryId: "s1", message: "sweep text", queuedAt: r.now(), kind: "sweep" });
		r.world.busy = false;
		r.advance(10 * 60_000);
		await r.pass();
		const digests = r.store.wakes.rows("all").filter((w) => w.members.some((m) => m.deliveryId === "s1"));
		expect(digests.flatMap((w) => w.members.map((m) => m.deliveryId))).not.toContain("n1");
		expect(() =>
			r.store.fresh.mint({
				commandId: "x#1",
				deliveryId: "x",
				seq: 1,
				threadId: "t",
				gen: 1,
				text: "t",
				newsIds: ["n1"],
				createdAt: 1,
			}),
		).toThrow();
	});
});

describe("fresh ownership through a restart with the policy off", () => {
	test("an unresolved command is finished by the same command, never the webhook, and nothing new is started fresh", async () => {
		const r = make();
		r.enqueue("w1");
		r.plan.t3.push("lost");
		await r.pass();
		expect(r.store.fresh.commands("w1")[0]?.result).toBeUndefined();
		// freshContext is turned off and the daemon restarted, over the same database
		r.world.policy = "off";
		r.restart();
		r.advance(16 * 60_000);
		await r.pass();
		expect(r.row("w1")?.status).toBe("delivered");
		expect(r.truth.web).toHaveLength(0);
		expect(r.truth.messages).toHaveLength(1);
		expect(r.events.some((e) => e.e === "fresh-draining")).toBe(true);
		expect(alarmCount(r, "fresh-draining")).toBe(1);
		// and a NEW wake goes by the webhook, as it always did
		r.enqueue("w2");
		await r.pass();
		expect(r.truth.web.map((m) => m.id)).toEqual(["w2"]);
		expect(r.store.fresh.commands("w2")).toHaveLength(0);
	});

	test("with nothing unanswered and the policy off there is no lane at all: no alarm, no command, the webhook as ever", async () => {
		const r = make({ policy: "off" });
		r.enqueue("w1");
		await r.pass();
		expect(r.truth.web.map((m) => m.id)).toEqual(["w1"]);
		expect(r.store.fresh.commands("w1")).toHaveLength(0);
		expect(r.alerts).toEqual([]);
	});
});

describe("a mode flip never gives a wake two transports (fix round 1, finding 2)", () => {
	test("T3 proved a command rejected, freshContext went off, the webhook accepted the wake and the daemon was killed, fresh went on again: no command, no second delivery over RPC", async () => {
		const r = make();
		r.hold("n1");
		r.enqueue("w1");
		r.plan.t3.push("reject");
		await r.pass();
		r.advance(16 * 60_000);
		await r.pass();
		expect(r.store.fresh.commands("w1")[0]?.result?.outcome).toBe("rejected");
		// freshContext off, nothing unanswered: main's own relay, which can record nothing about the fresh lane. The webhook accepts, the daemon is killed.
		r.world.policy = "off";
		r.restart();
		r.advance(60_000);
		r.crashAt("accepted");
		await drain(r, 1);
		expect(r.truth.web.map((w) => w.id)).toEqual(["w1"]);
		expect(r.row("w1")?.status).toBe("pending");
		// freshContext on again: the wake has another path's attempt behind it, so the lane never mints for it
		r.world.policy = "every-wake";
		r.restart();
		await drain(r, 3);
		expect(r.truth.messages).toHaveLength(0);
		expect(r.store.fresh.commands("w1")).toHaveLength(1);
		expect(r.row("w1")?.status).toBe("delivered");
		// and the news it would have carried is not in two places: the webhook's wake carries it once
		const all = r.truth.web.map((w) => w.text).join("\n");
		expect(all.match(/news text n1/g)?.length ?? 0).toBeLessThanOrEqual(r.truth.web.length);
		expect(r.truth.messages.filter((m) => m.text.includes("news text n1"))).toHaveLength(0);
	});
});

describe("keeping and pruning the commands", () => {
	test("a finished wake's commands go after three days; a wake still live, and a cancelled wake with an unresolved command, keep theirs", async () => {
		const r = make();
		r.enqueue("done");
		r.enqueue("live");
		r.enqueue("cancelled");
		r.plan.t3.push("ok", "down", "down");
		await r.pass();
		r.cancel("cancelled");
		r.advance(4 * 24 * 3600_000);
		expect(r.store.fresh.prune(r.now() - 3 * 24 * 3600_000)).toBe(1);
		expect(r.store.fresh.commands("done")).toHaveLength(0);
		expect(r.store.fresh.commands("live")).toHaveLength(1);
		expect(r.store.fresh.commands("cancelled")).toHaveLength(1);
		// the news a cancelled wake's unresolved command claims stays claimed for good
		expect(
			r.store.fresh
				.unresolved()
				.map((c) => c.deliveryId)
				.sort(),
		).toEqual(["cancelled", "live"]);
	});
});

describe("one transport after a wake leaves the lane (seed 163141 of the model)", () => {
	test("a wake T3 rejected and the webhook then accepted, its reply lost, is never given a command when fresh is turned on again", async () => {
		const r = make();
		r.enqueue("w2");
		r.plan.t3.push("reject");
		await r.pass();
		// freshContext off: the very same command is asked once more, T3's receipt proves the rejection, and the wake goes by the webhook
		r.world.policy = "off";
		r.restart();
		r.crashAt("accepted");
		await drain(r, 3);
		expect(r.truth.web.map((w) => w.id)).toEqual(["w2"]);
		expect(r.store.fresh.left("w2")).toBe(true);
		expect(r.row("w2")?.status).toBe("pending");
		// the policy comes back on: the wake is sent again, by the webhook, never by a second command
		r.world.policy = "every-wake";
		r.restart();
		await drain(r, 3);
		expect(r.truth.messages).toHaveLength(0);
		expect(r.store.fresh.commands("w2")).toHaveLength(1);
		expect(r.row("w2")?.status).toBe("delivered");
	});
});

describe("the legacy transport records of #152 and #154", () => {
	const seedLegacy = (r: FreshRig) => {
		r.store.state.set("t3:wake-transport", {
			"singleton-rpc": { via: "rpc", at: 1, dispatchedAt: 2, thread: "steward-1" },
			"singleton-web": { via: "webhook", at: 1, attemptedAt: 2 },
		});
		r.store.state.set("t3:wake-transport:perwake-rpc", { via: "rpc", at: 1, dispatchedAt: 2 });
		for (const id of ["singleton-rpc", "singleton-web", "perwake-rpc"]) r.enqueue(id, "handoff");
	};

	test("the exact key, with no trailing colon, and the per-wake keys are both found when the lane runs: a wake that may have landed over RPC is never sent by the webhook", async () => {
		const r = make();
		expect(legacyKeys(r.store)).toEqual([]);
		seedLegacy(r);
		r.restart();
		await drain(r, 3);
		expect(r.row("singleton-rpc")?.status).toBe("dead_letter");
		expect(r.row("perwake-rpc")?.status).toBe("dead_letter");
		expect(r.truth.web.map((m) => m.id)).toEqual(["singleton-web"]);
		expect(alarmCount(r, "wake-legacy-fenced")).toBe(1);
		expect(legacyKeys(r.store)).toEqual([]);
		// the bug this guards: a prefix with the colon never matches the singleton
		expect(LEGACY_KEY.endsWith(":")).toBe(false);
	});

	test("it is the same while the lane only finishes a command (freshContext off, one unanswered)", async () => {
		const r = make();
		r.enqueue("w1");
		r.plan.t3.push("down");
		await r.pass();
		seedLegacy(r);
		r.world.policy = "off";
		r.restart();
		await drain(r, 3);
		expect(r.row("singleton-rpc")?.status).toBe("dead_letter");
		expect(r.truth.web.some((m) => m.id === "singleton-rpc" || m.id === "perwake-rpc")).toBe(false);
	});

	test("with freshContext off and nothing unanswered the relay is main's own: it neither reads nor fences the records (main's transport settles them)", async () => {
		const r = make({ policy: "off" });
		seedLegacy(r);
		r.restart();
		await drain(r, 3);
		expect(legacyKeys(r.store).sort()).toEqual(["t3:wake-transport", "t3:wake-transport:perwake-rpc"]);
		expect(r.row("singleton-rpc")?.status).not.toBe("dead_letter");
		expect(alarmCount(r, "wake-legacy-fenced")).toBe(0);
	});
});
