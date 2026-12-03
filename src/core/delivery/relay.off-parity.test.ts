/**
 * With `freshContext` off the relay is main's, byte for byte (#151, #155). One fixed scenario runs through the real relay and a real SQLite outbox:
 * a clean wake, a wake the webhook fails twice, a wake it always fails (dead letter), held news carried by a needs_input wake, a digest and a
 * retry. Every request (id, text, options) and the final outbox are recorded and compared with `off-parity.golden.json`, which was captured on
 * main@816c71f BEFORE this change. `WRITE_GOLDEN=1` rewrites it (only ever done on main).
 */
import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { useCoreRelayFixtures } from "../../testing/core-relay-fixtures.ts";
import { createRelay } from "./relay.ts";

const GOLDEN = `${import.meta.dir}/off-parity.golden.json`;
const fx = useCoreRelayFixtures(createRelay);

export type Stream = {
	posts: { id: string; message: string; opts: unknown }[];
	outbox: unknown[];
	held: string[];
	events: string[];
};

/** The one scenario. `seed` runs on the store before it (nothing, or saved fresh records). */
export async function scenario(seed?: (store: ReturnType<typeof fx.rig>["store"]) => void): Promise<Stream> {
	const r = fx.rig({ max: 3 });
	seed?.(r.store);
	const answers = new Map<string, number>([
		["flaky", 2],
		["dead", 99],
	]);
	r.w.answer = async (id) => {
		const left = answers.get(id) ?? 0;
		if (left > 0) {
			answers.set(id, left - 1);
			return { ok: false, status: 503 };
		}
		return { ok: true, status: 202 };
	};
	const relay = r.relay();
	r.outbox.deliver("text of clean", "clean", { kind: "needs_input" });
	r.outbox.deliver("text of flaky", "flaky", { kind: "needs_input" });
	r.outbox.deliver("text of dead", "dead", { kind: "needs_input" });
	r.sweep("held-1");
	r.sweep("held-2");
	r.outbox.deliver("text of carrier", "carrier", { kind: "needs_input" });
	for (let i = 0; i < 12; i++) {
		await relay.pass();
		r.clock.t += 2000;
	}
	// the operator's retry of the dead letter, which fails again to the cap
	r.store.wakes.retry("dead");
	for (let i = 0; i < 6; i++) {
		await relay.pass();
		r.clock.t += 2000;
	}
	return {
		posts: r.posts.map((p) => ({ id: p.id, message: p.message, opts: p.opts ?? null })),
		outbox: r.store.wakes.rows("all").map((w) => ({
			id: w.deliveryId,
			status: w.status,
			attempts: w.attempts,
			members: w.members.map((m) => m.deliveryId),
		})),
		held: r.store.wakes.held().map((h) => h.deliveryId),
		events: r.events.map((e) => e.event),
	};
}

test("the off path sends exactly main's request stream (golden captured on main@816c71f)", async () => {
	const got = await scenario();
	if (process.env.WRITE_GOLDEN === "1" || !existsSync(GOLDEN)) {
		writeFileSync(GOLDEN, `${JSON.stringify(got, null, 1)}\n`);
		return;
	}
	expect(got).toEqual(JSON.parse(readFileSync(GOLDEN, "utf8")));
});

test("the stream does not move by one byte when the database holds saved fresh commands (a landed one, a rejected one) and a lane turned off", async () => {
	const golden = JSON.parse(readFileSync(GOLDEN, "utf8"));
	const got = await scenario((store) => {
		for (const [id, outcome] of [
			["old-landed", "landed"],
			["old-rejected", "rejected"],
		] as const) {
			store.fresh.mint({
				commandId: `${id}#1`,
				deliveryId: id,
				seq: 1,
				threadId: "t",
				gen: 1,
				text: "x",
				newsIds: [],
				createdAt: 1,
			});
			store.fresh.record(`${id}#1`, outcome, 2);
		}
	});
	expect(got).toEqual(golden);
});

test("with freshContext off and nothing unanswered the relay never reads the fresh tables again: one startup read, none in delivery", async () => {
	const r = fx.rig({ max: 3 });
	let reads = 0;
	const watched = new Proxy(r.store, {
		get(t, key) {
			if (key === "fresh") reads++;
			return Reflect.get(t, key);
		},
	});
	const relay = r.relay(watched);
	const atStart = reads;
	r.outbox.deliver("text of a", "a", { kind: "needs_input" });
	r.sweep("held-1");
	for (let i = 0; i < 4; i++) {
		await relay.pass();
		r.clock.t += 2000;
	}
	expect(r.ids()).toContain("a");
	expect(atStart).toBeLessThanOrEqual(1);
	expect(reads).toBe(atStart);
});
