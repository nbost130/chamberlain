/**
 * A wake held by its transport's preparation gate (fresh-wake.ts waiting for T3's record, #153) is never counted as an attempt, so no number
 * of passes can dead-letter a wake that was never sent; and the gate is told which wake it is looking at.
 */
import { expect, test } from "bun:test";
import { useCoreRelayFixtures } from "../../testing/core-relay-fixtures.ts";
import { preparationFailed } from "./preflight.ts";
import { createRelay } from "./relay.ts";

const fx = useCoreRelayFixtures(createRelay);

test("a wake whose preparation is held for many passes keeps all its attempts, is never dead-lettered, and is sent once the hold lifts", async () => {
	const seen: (string | undefined)[] = [];
	let held = true;
	const r = fx.rig({
		max: 3,
		prepare: async (_thread, _target, deliveryId) => {
			seen.push(deliveryId);
			return held ? { ...preparationFailed("unreachable"), retryAfterMs: 1000 } : { ok: true };
		},
	});
	r.sweep("w1");
	const relay = r.relay();
	for (let i = 0; i < 12; i++) {
		await relay.pass();
		r.clock.t += 5000;
	}
	expect(r.posts).toEqual([]);
	expect(r.store.wakes.find("w1")).toMatchObject({ status: "pending", attempts: 0 });
	expect(new Set(seen)).toEqual(new Set(["w1"]));
	held = false;
	await relay.pass();
	expect(r.posts.map((p) => p.id)).toEqual(["w1"]);
	expect(r.store.wakes.find("w1")).toMatchObject({ status: "delivered", attempts: 1 });
});
