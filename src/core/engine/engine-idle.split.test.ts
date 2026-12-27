/** The idle-parents wake against the relay's byte bound: a long list goes as several parts, and no thread is lost. */
import { describe, expect, test } from "bun:test";
import { CFG, NOW, rec, sel } from "../../testing/core-idle-parents-fixtures.ts";
import { memStore } from "../../testing/store.ts";
import { idleKey, idleParentFindings, idleParentsSource, idlePrior } from "../decide/idle-parents.ts";
import { IDLE_WAKE_MAX_BYTES, idleWakes } from "../decide/idle-wake.ts";
import { createOutbox } from "../delivery/deliver.ts";
import { runSource } from "../items/source.ts";
import { classifyPrompt } from "../steward/steward-segments.ts";
import { encodedSendBytes, TRANSFER_DIGEST_MAX_BYTES } from "../steward/steward-types.ts";

const COUNT = 250;
/** Long, multibyte closings: the worst an excerpt and title clip can leave. */
const threads = Array.from({ length: COUNT }, (_, i) =>
	rec(`t${i}`, 1000 - i, `${"完了しました。".repeat(100)} end ${i}?`),
);

async function notified(n: number) {
	const store = memStore();
	const out = await runSource(
		store,
		idleParentsSource({
			cfg: { ...CFG, maxThreads: n },
			select: async () => sel(threads.slice(0, n)),
			prior: () => idlePrior(store),
		}),
		{ now: NOW },
	);
	return { store, items: out.notified };
}

describe("the idle-parents wake stays under the relay byte bound", () => {
	test("a list far over the bound is split, every part under it, every thread exactly once", async () => {
		const { items } = await notified(COUNT);
		const wakes = idleWakes(items, false, NOW);
		expect(wakes.length).toBeGreaterThan(1);
		expect(new Set(wakes.map((w) => w.deliveryId)).size).toBe(wakes.length);
		let listed = 0;
		for (const [i, w] of wakes.entries()) {
			expect(encodedSendBytes(w.message, w.deliveryId)).toBeLessThanOrEqual(IDLE_WAKE_MAX_BYTES);
			expect(IDLE_WAKE_MAX_BYTES).toBeLessThan(TRANSFER_DIGEST_MAX_BYTES);
			const here = w.message.match(/\(threadId t\d+\)/g)?.length ?? 0;
			expect(w.message).toContain(
				`[chamberlain] idle threads: part ${i + 1} of ${wakes.length}. ${here} top-level thread`,
			);
			expect(w.message).toContain("Handle every thread listed");
			expect(classifyPrompt(w.message)?.kind).toBe("idle-parents");
			listed += here;
		}
		expect(listed).toBe(COUNT);
		const all = wakes.map((w) => w.message).join("\n");
		for (let i = 0; i < COUNT; i++) expect(all).toContain(`(threadId t${i})`);
	});

	test("a hand-off does not list a thread again with its older last message", () => {
		const old = rec("t0", 50, "earlier closing");
		const now = rec("t0", 10, "newer closing");
		const found = idleParentFindings(sel([now]), CFG, {
			handoff: [{ dedupKey: idleKey(old), text: "old line" }],
		});
		expect(found.map((f) => f.dedupKey)).toEqual([idleKey(now)]);
	});

	test("a list that fits is one wake, with the plain delivery id and no part label", async () => {
		const { items } = await notified(3);
		const wakes = idleWakes(items, false, NOW);
		expect(wakes).toHaveLength(1);
		expect(wakes[0]!.deliveryId).toBe(`idle-parents:${NOW}`);
		expect(wakes[0]!.message).toStartWith("[chamberlain] idle threads: 3 top-level threads");
	});

	test("every part enters the outbox in the decision's commit, and a repeat writes nothing", async () => {
		const { store, items } = await notified(COUNT);
		const outbox = createOutbox({ store, log: () => {}, now: () => NOW });
		const wakes = idleWakes(items, false, NOW).map((w) => ({ ...w, meta: { kind: "sweep" } }));
		expect(outbox.commit(() => wakes)).toBe("queued");
		expect(
			store.wakes
				.held(null)
				.map((h) => h.deliveryId)
				.sort(),
		).toEqual(wakes.map((w) => w.deliveryId).sort());
		expect(outbox.commit(() => wakes)).toBe("known");
		expect(store.wakes.held(null)).toHaveLength(wakes.length);
	});
});
