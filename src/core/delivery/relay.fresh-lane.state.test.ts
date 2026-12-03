/**
 * The fresh lane (#151, #155): the claim on the news, keeping and pruning the commands, and a wake that left the lane for the webhook. The startup guard
 * (a restart in another mode with a wake in flight) is in relay.fresh-lane.start.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { useFreshRig } from "../../testing/fresh-lane-fixtures.ts";

const { make, drain } = useFreshRig();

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

describe("a command T3 has not answered is resent whatever the webhook's readiness", () => {
	test("with no webhook URL the unanswered command still goes over RPC, while a wake that needs the webhook waits as it always did", async () => {
		const r = make();
		r.enqueue("w1");
		r.plan.t3.push("down");
		await r.pass();
		r.world.webhookUp = false;
		r.enqueue("hand-off", "handoff");
		r.advance(16 * 60_000);
		await r.pass();
		expect(r.row("w1")?.status).toBe("delivered");
		expect(r.truth.messages).toHaveLength(1);
		expect(r.row("hand-off")?.status).toBe("pending");
		expect(r.truth.web).toHaveLength(0);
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
	test("a wake T3 rejected and the lane then handed to the webhook, its reply lost, is never given a command when the daemon restarts in the same mode", async () => {
		const r = make();
		r.enqueue("w2");
		r.plan.t3.push("reject");
		await r.pass();
		r.advance(16 * 60_000);
		await r.pass();
		expect(r.store.fresh.commands("w2")[0]?.result?.outcome).toBe("rejected");
		// no command can be made now (no template, no token): the lane lets the wake go by the webhook, which accepts, and the daemon is killed
		r.world.noCommands = true;
		r.advance(60_000);
		r.crashAt("accepted");
		await drain(r, 1);
		expect(r.truth.web.map((w) => w.id)).toEqual(["w2"]);
		expect(r.store.fresh.left("w2")).toBe(true);
		// a restart in the same mode is never refused, and the lane does not mint for a wake it handed over
		r.world.noCommands = false;
		r.restart();
		expect(r.refusals).toEqual([]);
		await drain(r, 3);
		expect(r.truth.messages).toHaveLength(0);
		expect(r.store.fresh.commands("w2")).toHaveLength(1);
		expect(r.row("w2")?.status).toBe("delivered");
	});
});
