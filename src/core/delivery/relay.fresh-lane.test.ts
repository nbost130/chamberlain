/**
 * The fresh lane (#151, #155) under the real relay and a real SQLite outbox, with a fake T3 that keeps real receipts (src/testing/fresh-relay-rig.ts): the command is immutable, and a crash at any step loses nothing. Each test is one required property and fails on `main` or on a deliberate mutation (see the PR description).
 */
import { describe, expect, test } from "bun:test";
import { useFreshRig } from "../../testing/fresh-lane-fixtures.ts";

const { make, drain, past, sentTo } = useFreshRig();

describe("a fresh wake is one immutable command", () => {
	test("it goes to T3 as one command, never to the webhook, and is delivered", async () => {
		const r = make();
		r.enqueue("w1");
		await r.pass();
		expect(sentTo(r, "steward-1")).toHaveLength(1);
		expect(r.truth.web).toHaveLength(0);
		expect(r.row("w1")).toMatchObject({ status: "delivered", attempts: 1 });
		expect(r.store.fresh.commands("w1")).toMatchObject([
			{ seq: 1, threadId: "steward-1", gen: 1, result: { outcome: "landed" } },
		]);
	});

	test("a lost reply is answered by sending the identical command again: one message in T3, the wake delivered, its news delivered once (#155-3)", async () => {
		const r = make();
		r.hold("n1");
		r.hold("n2");
		r.enqueue("w1");
		r.plan.t3.push("lost");
		await r.pass();
		expect(r.row("w1")?.status).toBe("pending");
		const [first] = r.store.fresh.commands("w1");
		expect(first?.newsIds.sort()).toEqual(["n1", "n2"]);
		// news that arrives after the first send is NOT part of it, and must not be swallowed by the resend's settlement
		r.hold("n3");
		await drain(r, 3);
		expect(sentTo(r, "steward-1")).toHaveLength(1);
		expect(r.truth.requests).toHaveLength(2);
		expect(r.truth.requests[1]?.text).toBe(r.truth.requests[0]?.text);
		expect(r.row("w1")?.status).toBe("delivered");
		expect(r.store.wakes.isDelivered("n1") && r.store.wakes.isDelivered("n2")).toBe(true);
		expect(r.store.wakes.held().map((h) => h.deliveryId)).toContain("n3");
		expect(r.store.wakes.isDelivered("n3")).toBe(false);
		const text = sentTo(r, "steward-1")[0]?.text ?? "";
		expect(text).toContain("news text n1");
		expect(text).not.toContain("news text n3");
		// n3 goes with the next wake, once
		r.enqueue("w2");
		await drain(r, 2);
		const all = r.truth.messages.map((m) => m.text).join("\n");
		expect(all.match(/news text n3/g)).toHaveLength(1);
	});

	test("the command's text, thread and news never change: rights and the Steward move between the tries and the resend is byte-identical", async () => {
		const r = make();
		r.hold("n1");
		r.enqueue("w1");
		r.plan.t3.push("lost");
		await r.pass();
		r.switchSteward("steward-2");
		// a switch clears the attempt stamps of the rows in flight, so only the command itself still knows its generation
		r.store.steward.clearAllAttemptGens();
		r.hold("n-late");
		r.advance(past);
		await r.pass();
		expect(r.truth.requests).toHaveLength(2);
		expect(r.truth.requests[1]).toEqual(r.truth.requests[0] as never);
		expect(r.truth.requests[1]?.thread).toBe("steward-1");
		// the old thread answered with its receipt: no conflict, and the wake is delivered, recorded for the generation it was composed for
		expect(r.row("w1")?.status).toBe("delivered");
		expect(r.store.steward.current()?.gen).toBe(2);
		expect(r.store.fresh.commands("w1")[0]).toMatchObject({ gen: 1, threadId: "steward-1" });
		// and the delivery ledger says generation 1, the one it was composed for, though generation 2 is current when it lands
		expect(r.store.steward.ledger(r.row("w1")?.id as number)).toMatchObject({ gen: 1, origin: "live" });
		expect(r.store.wakes.held().map((h) => h.deliveryId)).toEqual(["n-late"]);
	});
});

describe("a crash at any step loses neither the wake's fresh start nor its budget", () => {
	test("killed inside the transaction that counts the attempt and mints the command: nothing of either exists, and the restart still goes fresh", async () => {
		const r = make({ max: 1 });
		r.enqueue("w1");
		r.crashAt("attempt-begun");
		await r.pass();
		expect(r.row("w1")).toMatchObject({ status: "pending", attempts: 0 });
		expect(r.row("w1")?.lastAttemptAt).toBeUndefined();
		expect(r.store.fresh.commands("w1")).toHaveLength(0);
		r.restart();
		await r.pass();
		expect(r.row("w1")?.status).toBe("delivered");
		expect(sentTo(r, "steward-1")).toHaveLength(1);
		expect(r.truth.web).toHaveLength(0);
	});

	test("killed between the two writes of the try, the count and the command: neither exists (they are one transaction)", async () => {
		const r = make();
		r.enqueue("w1");
		r.crashAt("command-minting");
		await r.pass();
		expect(r.row("w1")).toMatchObject({ status: "pending", attempts: 0 });
		expect(r.row("w1")?.lastAttemptAt).toBeUndefined();
		expect(r.store.fresh.commands("w1")).toHaveLength(0);
		r.restart();
		await r.pass();
		expect(sentTo(r, "steward-1")).toHaveLength(1);
		expect(r.truth.web).toHaveLength(0);
	});

	test("killed right after EACH committed transaction of a fresh try: no state has a counted attempt without its command, or the reverse, and the restart finishes it once", async () => {
		let kills = 0;
		for (let n = 1; n <= 8; n++) {
			const r = make();
			r.hold("n1");
			r.enqueue("w1");
			r.killAfterCommit(n);
			await r.pass();
			if (!r.inst.dead) {
				r.close();
				break;
			}
			kills++;
			expect([n, (r.row("w1")?.attempts ?? 0) > 0]).toEqual([n, r.store.fresh.commands("w1").length > 0]);
			r.restart();
			await r.pass();
			expect(sentTo(r, "steward-1")).toHaveLength(1);
			expect(r.truth.web).toHaveLength(0);
			expect(r.row("w1")?.status).toBe("delivered");
			expect(r.store.wakes.isDelivered("n1")).toBe(true);
			r.close();
		}
		expect(kills).toBeGreaterThanOrEqual(2);
	});

	test("killed after the commit and before the send: the command and the attempt both exist, and the restart sends THAT command", async () => {
		const r = make();
		r.enqueue("w1");
		r.crashAt("attempt-counted");
		await r.pass();
		const [c] = r.store.fresh.commands("w1");
		expect(c?.result).toBeUndefined();
		expect(r.row("w1")?.attempts).toBe(1);
		expect(r.truth.requests).toHaveLength(0);
		r.restart();
		await r.pass();
		expect(r.truth.requests).toHaveLength(1);
		expect(r.truth.requests[0]?.text).toBe(c?.text);
		expect(r.row("w1")?.status).toBe("delivered");
		expect(r.truth.web).toHaveLength(0);
	});

	test("T3 committed and the daemon died before the reply: the restart's resend replays, the wake is delivered once and its news bound once", async () => {
		const r = make();
		r.hold("n1");
		r.enqueue("w1");
		r.plan.t3.push("crash-after");
		await r.pass();
		expect(sentTo(r, "steward-1")).toHaveLength(1);
		r.restart();
		await r.pass();
		expect(sentTo(r, "steward-1")).toHaveLength(1);
		expect(r.row("w1")?.status).toBe("delivered");
		expect(r.store.wakes.isDelivered("n1")).toBe(true);
		expect(r.store.wakes.held()).toHaveLength(0);
	});

	test("killed after the answer and before the delivered commit: nothing is half recorded, the restart finishes it", async () => {
		const r = make();
		r.hold("n1");
		r.enqueue("w1");
		r.crashAt("accepted");
		await r.pass();
		expect(r.store.fresh.commands("w1")[0]?.result).toBeUndefined();
		expect(r.store.wakes.isDelivered("n1")).toBe(false);
		r.restart();
		await r.pass();
		expect(sentTo(r, "steward-1")).toHaveLength(1);
		expect(r.store.fresh.commands("w1")[0]?.result?.outcome).toBe("landed");
		expect(r.store.wakes.isDelivered("n1")).toBe(true);
	});
});
