/**
 * The findings of every review round of #151, #153, #155 and #156, as schedules on the real relay and a real SQLite outbox (fresh-relay-rig.ts).
 * Each is judged by what REALLY reached the fake T3 and the webhook (the rig's truth), never by what the relay says about itself. The randomized
 * model (relay-fresh-model.test.ts) runs the same machine over random schedules.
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

/** Passes with time moving, as the daemon's poll does, until the wake is out of `pending` or the passes run out. */
async function drain(r: FreshRig, id: string, passes = 12, by = STEP) {
	for (let i = 0; i < passes && r.row(id)?.status === "pending"; i++) {
		await r.pass();
		r.advance(by);
	}
}
const landed = (r: FreshRig, text: string) =>
	r.truth.rpc.filter((m) => m.text.includes(text)).length + r.truth.web.filter((m) => m.text.includes(text)).length;

test("#156-1: a crash between a counted attempt and its send, below the cap, is refunded: a wake is dead-lettered only after a send started in EACH counted attempt", async () => {
	const r = make(3);
	r.enqueue("w", "sweep");
	r.plan.rpc.push("refused", "refused", "refused");
	r.plan.web.push("fail", "fail", "fail");
	await r.pass(); // attempt 1: a real failed send
	expect(r.row("w")).toMatchObject({ status: "pending", attempts: 1 });
	r.advance(STEP);
	r.crashAt("attempt-counted");
	await r.pass(); // attempt 2 is counted and the process dies before its send
	expect(r.row("w")).toMatchObject({ attempts: 2 });
	r.restart();
	r.advance(STEP);
	await r.pass(); // attempt 2 is given back and made again: a real failed send
	expect(r.row("w")).toMatchObject({ status: "pending", attempts: 2 });
	expect(r.truth.started.get("w")).toBe(2);
	r.advance(STEP);
	await r.pass(); // the third real send: only now is the budget spent
	expect(r.row("w")).toMatchObject({ status: "dead_letter", attempts: 3 });
	expect(r.truth.started.get("w")).toBe(3);
});

test("#156-1: the refund does not depend on the clock: attempts that share a millisecond are told apart by the attempt, not the time", async () => {
	const r = make(2);
	r.enqueue("w", "sweep");
	r.plan.rpc.push("refused");
	r.plan.web.push("fail");
	await r.pass(); // a real failed send at time T
	r.crashAt("attempt-counted");
	await r.pass(); // attempt 2 counted at the SAME T, and the process dies
	r.restart();
	await r.pass(); // still T: the crashed attempt is refunded, this one really sends
	expect(r.row("w")).toMatchObject({ status: "delivered" });
	expect(r.truth.started.get("w")).toBe(2);
});

test("#156-2: an idle Steward's composition does not take news that is already riding in a send with no answer; the receipt settles exactly that news", async () => {
	const r = make();
	r.hold("n1");
	r.enqueue("w");
	r.plan.rpc.push("lost"); // landed, the reply is lost
	await r.pass();
	expect(r.row("w")).toMatchObject({ status: "pending" });
	expect(landed(r, "news text n1")).toBe(1);
	r.hold("n2"); // later news
	r.advance(STEP);
	await r.pass(); // idle: composition must not claim n1; the receipt settles w, with n1
	expect(r.row("w")).toMatchObject({ status: "delivered" });
	expect(r.store.wakes.isDelivered("n1")).toBe(true);
	await drain(r, "w");
	for (let i = 0; i < 4; i++) {
		r.advance(STEP * 4);
		await r.pass();
	}
	expect(landed(r, "news text n1")).toBe(1);
	expect(landed(r, "news text n2")).toBe(1);
	expect(r.store.wakes.isDelivered("n2")).toBe(true);
});

test("#156-2: the same, with the Steward busy while the receipt appears: later news stays held until it can go, once", async () => {
	const r = make();
	r.world.busy = true;
	r.hold("n1");
	r.enqueue("w");
	r.plan.rpc.push("lost");
	await r.pass();
	r.hold("n2");
	r.advance(STEP);
	await r.pass();
	expect(r.row("w")).toMatchObject({ status: "delivered" });
	expect(r.store.wakes.isDelivered("n1")).toBe(true);
	expect(r.store.wakes.isDelivered("n2")).toBe(false);
	r.world.busy = false;
	for (let i = 0; i < 4; i++) {
		r.advance(STEP * 4);
		await r.pass();
	}
	expect(landed(r, "news text n1")).toBe(1);
	expect(landed(r, "news text n2")).toBe(1);
});

test("#156-3: a timeout on the FINAL attempt does not dead-letter a wake whose RPC landed: the backend's record decides first", async () => {
	const r = make(1);
	r.enqueue("w");
	r.plan.rpc.push("lost");
	await r.pass();
	expect(r.row("w")).toMatchObject({ status: "pending" });
	await drain(r, "w");
	expect(r.row("w")).toMatchObject({ status: "delivered" });
	expect(landed(r, "text of w")).toBe(1);
});

test("#156-3: a final-attempt timeout that did NOT land is not a failure: once the backend shows it absent the attempt is given back and the wake is sent again", async () => {
	const r = make(1);
	r.enqueue("w");
	r.plan.rpc.push("timeout");
	await r.pass();
	r.advance(STEP);
	await r.pass();
	expect(r.row("w")).toMatchObject({ status: "pending" }); // inside the grace: not yet shown absent
	r.advance(LANDING_GRACE_MS);
	await r.pass();
	expect(r.row("w")).toMatchObject({ status: "delivered", attempts: 1 });
	expect(r.truth.started.get("w")).toBe(2);
	expect(landed(r, "text of w")).toBe(1);
});

test("#156-4: a wake that waits while other wakes deliver normally raises exactly ONE alarm, across restarts; healthy wakes raise none", async () => {
	const r = make();
	r.enqueue("stuck");
	r.plan.rpc.push("lost");
	await r.pass();
	r.world.partitioned = true; // T3's record cannot be read
	for (let n = 0; n < 40; n++) {
		r.enqueue(`ok-${n}`, "sweep");
		r.advance(STEP * 2);
		if (n % 3 === 0) r.restart();
		await r.pass();
	}
	expect(r.row("stuck")).toMatchObject({ status: "pending" });
	expect(r.row("ok-39")).toMatchObject({ status: "delivered" });
	expect(r.alarms.filter((k) => k.startsWith("wake-held:"))).toEqual(["wake-held:stuck"]);
	r.world.partitioned = false;
	await drain(r, "stuck");
	expect(r.row("stuck")).toMatchObject({ status: "delivered" });
});

test("#156-4: a wake held only briefly raises no alarm", async () => {
	const r = make();
	r.enqueue("brief");
	r.plan.rpc.push("lost");
	await r.pass();
	r.world.partitioned = true;
	r.advance(STEP);
	await r.pass();
	r.world.partitioned = false;
	r.advance(STEP);
	await r.pass();
	expect(r.row("brief")).toMatchObject({ status: "delivered" });
	expect(r.alarms.filter((k) => k.startsWith("wake-held:"))).toEqual([]);
});

test("#155-1: after one real failed send, a crash before the final send does not dead-letter the wake", async () => {
	const r = make(2);
	r.enqueue("w", "sweep");
	r.plan.rpc.push("refused");
	r.plan.web.push("fail");
	await r.pass();
	r.crashAt("attempt-counted");
	r.advance(STEP);
	await r.pass();
	r.restart();
	r.advance(STEP);
	await r.pass();
	expect(r.row("w")).toMatchObject({ status: "delivered" });
	expect(r.truth.started.get("w")).toBe(2);
});

test("#155-1: a send that DID start in the last counted attempt, then a crash, is settled against the backend: absent, it is sent again, never dead-lettered unanswered", async () => {
	const r = make(1);
	r.enqueue("w");
	r.plan.rpc.push("crash-before");
	await r.pass();
	expect(r.truth.started.get("w")).toBe(1);
	r.restart();
	await drain(r, "w", 6, LANDING_GRACE_MS);
	expect(r.row("w")).toMatchObject({ status: "delivered" });
	expect(r.truth.started.get("w")).toBe(2);
});

test("#155-2: a record from before the upgrade (one entry, no thread, no ledger row) is read: an RPC wake that landed is not sent again", async () => {
	const r = make();
	r.enqueue("legacy");
	r.store.wakes.beginAttempt(r.row("legacy")?.id as number, r.now());
	r.store.state.set("t3:wake-transport", { legacy: { via: "rpc", at: r.now(), dispatchedAt: r.now() } });
	r.truth.rpc.push({ thread: "old", id: "legacy", text: "text of legacy", at: r.now() });
	r.advance(LANDING_GRACE_MS * 3);
	for (let i = 0; i < 3; i++) {
		await r.pass();
		r.advance(STEP);
	}
	// where the old dispatch went is not known, and its absence from the current thread proves nothing: the wake waits, nothing is sent again
	expect(r.row("legacy")).toMatchObject({ status: "pending" });
	expect(r.truth.rpc).toHaveLength(1);
	expect(r.truth.web).toEqual([]);
	r.truth.rpc.push({ thread: "new", id: "legacy", text: "text of legacy", at: r.now() });
	r.advance(STEP);
	await r.pass();
	expect(r.row("legacy")).toMatchObject({ status: "delivered" });
	expect(r.truth.web).toEqual([]);
});

test("#153-3: a wake the webhook may have accepted while the feature was off stays on the webhook when it is switched on and the wake retried", async () => {
	const r = make(1);
	r.world.enabled = false;
	r.plan.web.push("lost"); // reached the webhook, the reply was lost
	r.enqueue("w");
	await r.pass();
	expect(r.row("w")).toMatchObject({ status: "dead_letter" });
	expect(r.store.wakes.retry("w")).toBe("dead_letter");
	r.world.enabled = true;
	r.advance(STEP);
	await r.pass();
	expect(r.truth.rpc).toEqual([]);
	expect(r.truth.web).toHaveLength(2);
	expect(r.row("w")).toMatchObject({ status: "delivered" });
});

test("#153-1: a crash after the dispatch began, with T3's record unreadable, waits (never counted) however long, and is sent once the record can be read", async () => {
	const r = make(1);
	r.enqueue("w");
	r.plan.rpc.push("crash-before");
	await r.pass();
	r.restart();
	r.world.partitioned = true;
	for (let i = 0; i < 30; i++) {
		r.advance(STEP);
		await r.pass();
	}
	expect(r.row("w")).toMatchObject({ status: "pending", attempts: 1 });
	r.world.partitioned = false;
	await drain(r, "w", 6, LANDING_GRACE_MS);
	expect(r.row("w")).toMatchObject({ status: "delivered" });
});
