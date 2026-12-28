import { expect, test } from "bun:test";
import { HOLD_CEILING_MS } from "../core/decide/hold.ts";
import { STALE_AFTER_MS } from "../core/delivery/deliver.ts";
import { createRelay } from "../core/delivery/relay.ts";
import { askQuestion, getQuestion } from "../core/items/questions.ts";
import { heldOpen } from "../core/ops/afk-held.ts";
import { exceedsEncodedCap, TRANSFER_DIGEST_MAX_BYTES } from "../core/steward/steward-types.ts";
import { useCoreRelayFixtures } from "../testing/core-relay-fixtures.ts";
import { useWebQueueActionsFixtures } from "../testing/web-queue-actions-fixtures.ts";

const { T0, HOUR, hold, question, setup } = useWebQueueActionsFixtures();
const { rig } = useCoreRelayFixtures(createRelay);
const id = "Q-pass";
const deliveryId = `answer:item:${id}`;

function scenario(debounceMs = 0) {
	const web = setup();
	const r = rig({ store: web.store, debounceMs });
	r.clock.t = T0;
	askQuestion(web.store, question(id));
	hold(web.store, id);
	return { ...r, web, makeRelay: r.relay, relay: r.relay() };
}

test("dismissal closes the item and hold immediately, then waits through idle and busy deadlines", async () => {
	const r = scenario();
	expect((await r.web.post(id, "snooze", { until: new Date(T0 + HOUR).toISOString() })).status).toBe(200);
	expect(getQuestion(r.store, id)?.snooze).toBeDefined();
	expect((await r.web.post(id, "dismiss", { note: "   " })).status).toBe(200);
	expect(getQuestion(r.store, id)?.status).toBe("dismissed");
	expect(getQuestion(r.store, id)?.snooze).toBeUndefined();
	expect(heldOpen(r.store)).toEqual([]);

	r.w.gate = "busy";
	for (let elapsed = 0; elapsed <= HOLD_CEILING_MS; elapsed += 60_000) {
		r.clock.t = T0 + elapsed;
		await r.relay.pass();
	}
	r.w.gate = "idle";
	await r.relay.pass();
	r.w.ready = false;
	await r.relay.pass();
	expect(r.posts).toEqual([]);
	expect(r.alarms).toEqual([]);
	expect(r.store.wakes.held(null).map((h) => h.deliveryId)).toEqual([deliveryId]);
});

test("an old dismissal does not shorten the debounce and rides the resulting digest once", async () => {
	const debounceMs = 180_000;
	const r = scenario(debounceMs);
	expect((await r.web.post(id, "dismiss", {})).status).toBe(200);
	r.clock.t += HOUR;
	r.sweep("sweep:next");
	await r.relay.pass();
	r.clock.t += debounceMs - 1;
	await r.relay.pass();
	expect(r.posts).toEqual([]);
	r.clock.t++;
	await r.relay.pass();
	await r.relay.pass();
	expect(r.posts).toHaveLength(1);
	expect(r.posts[0]?.message).toContain(`dismissed decision-queue item ${id}`);
	expect(r.store.wakes.find(deliveryId)?.status).toBe("delivered");
	expect(r.store.wakes.held(null)).toEqual([]);
});

test("a passive dismissal stays held past the stale deadline without a warning or alarm", async () => {
	const r = scenario();
	expect((await r.web.post(id, "dismiss", {})).status).toBe(200);
	r.clock.t += STALE_AFTER_MS + 1;
	r.relay.audit();
	expect(r.store.wakes.held(null).map((h) => h.deliveryId)).toEqual([deliveryId]);
	expect(r.alarms).toEqual([]);
	expect(r.events.map((e) => e.event)).not.toContain("deliver-stale");
});

test("a sibling wake cannot carry a dismissal whose first POST still owes its delivered commit", async () => {
	const r = scenario();
	expect((await r.web.post(id, "dismiss", {})).status).toBe(200);
	r.outbox.deliver("First thread needs input", "thread:first", { kind: "needs_input" });
	r.clock.t++;
	r.outbox.deliver("Second thread needs input", "thread:second", { kind: "needs_input" });
	const first = r.store.wakes.find("thread:first")!;
	const store = r.store;
	let fail = true;
	const relay = r.makeRelay({
		...store,
		wakes: {
			...store.wakes,
			finish: (rowId, status, now) => {
				if (fail && rowId === first.id && status === "delivered") throw new Error("SQLITE_FULL");
				return store.wakes.finish(rowId, status, now);
			},
		},
	});
	await relay.pass();
	expect(r.ids()).toEqual(["thread:first", "thread:second"]);
	const notice = `dismissed decision-queue item ${id}`;
	expect(r.posts[0]?.message).toContain(notice);
	expect(store.wakes.find("thread:first")?.status).toBe("pending");
	expect(store.wakes.find("thread:second")?.status).toBe("delivered");
	expect(r.posts[1]?.message).not.toContain(notice);
	expect(store.wakes.held(null)).toEqual([]);
	expect(store.fresh.webhookClaims()).toMatchObject([{ item: deliveryId, wake: "thread:first" }]);

	fail = false;
	await relay.pass();
	expect(r.ids()).toEqual(["thread:first", "thread:second"]);
	expect(store.wakes.find("thread:first")?.status).toBe("delivered");
	expect(store.wakes.find(deliveryId)?.status).toBe("delivered");
	expect(store.wakes.held(null)).toEqual([]);
	expect(store.fresh.webhookClaims()).toEqual([]);
});

test("a dismissal with a note still wakes an idle Steward", async () => {
	const r = scenario(180_000);
	expect((await r.web.post(id, "dismiss", { note: "Handled upstream" })).status).toBe(200);
	await r.relay.pass();
	expect(r.ids()).toEqual([deliveryId]);
	expect(r.posts[0]?.message).toContain("note: Handled upstream");
});

test("a full digest leaves the dismissal held until an immediate wake can carry it", async () => {
	const r = scenario();
	expect((await r.web.post(id, "dismiss", {})).status).toBe(200);
	r.clock.t++;
	r.outbox.deliver("x".repeat(TRANSFER_DIGEST_MAX_BYTES - 1024), "sweep:large", { kind: "sweep" });
	await r.relay.pass();
	expect(r.ids()).toEqual(["sweep:large"]);
	expect(r.store.wakes.held(null).map((h) => h.deliveryId)).toEqual([deliveryId]);

	r.clock.t += HOUR;
	await r.relay.pass();
	expect(r.ids()).toEqual(["sweep:large"]);
	r.outbox.deliver("A thread needs input", "thread:input", { kind: "needs_input" });
	await r.relay.pass();
	expect(r.ids()).toEqual(["sweep:large", "thread:input"]);
	expect(r.posts[1]?.message).toContain(`dismissed decision-queue item ${id}`);
	expect(r.posts.every((p) => !exceedsEncodedCap(p.message, p.id))).toBe(true);
	expect(r.store.wakes.find(deliveryId)?.status).toBe("delivered");
	expect(r.store.wakes.held(null)).toEqual([]);
});

test("a transfer can carry a dismissal without changing the transfer's stored members", async () => {
	const r = scenario();
	expect((await r.web.post(id, "dismiss", {})).status).toBe(200);
	r.clock.t++;
	r.store.wakes.hold({ deliveryId: "transfer:1:g2", message: "Replay", queuedAt: r.clock.t, kind: "transfer" });
	await r.relay.pass();
	expect(r.ids()).toEqual(["transfer:1:g2"]);
	expect(r.posts[0]?.message).toContain(`dismissed decision-queue item ${id}`);
	expect(r.store.wakes.find("transfer:1:g2")?.members.map((m) => m.deliveryId)).toEqual(["transfer:1:g2"]);
	expect(r.store.wakes.find(deliveryId)?.status).toBe("delivered");
});
