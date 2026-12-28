/** The undelivered-message wake against the relay's byte bound: a long list goes as several parts, and no thread is lost. */
import { describe, expect, test } from "bun:test";
import { memStore } from "../../testing/store.ts";
import { LIST_WAKE_MAX_BYTES } from "../decide/list-wake.ts";
import { UNDELIVERED_DEFAULTS, undeliveredSource, undeliveredText } from "../decide/undelivered.ts";
import { undeliveredWakes } from "../decide/undelivered-wake.ts";
import { createOutbox } from "../delivery/deliver.ts";
import { runSource } from "../items/source.ts";
import { encodedSendBytes, TRANSFER_DIGEST_MAX_BYTES } from "../steward/steward-types.ts";

const COUNT = 250;
const NOW = 1_800_000_000_000;
/** Long multibyte titles: the worst the 80-character title clip can leave. */
const hits = Array.from({ length: COUNT }, (_, i) => ({
	server: "relay-host",
	threadId: `mcp:launch:t${i}`,
	title: `${"完了しました。".repeat(20)} ${i}`,
	runId: `run:${i}`,
}));

async function notified(n: number) {
	const store = memStore();
	const out = await runSource(
		store,
		undeliveredSource({
			cfg: UNDELIVERED_DEFAULTS,
			select: async () => ({ hits: hits.slice(0, n), unreadable: [] }),
			prior: () => [],
		}),
		{ now: NOW },
	);
	return { store, items: out.notified };
}

describe("the undelivered-message wake stays under the relay byte bound", () => {
	test("a list far over the bound is split, every part under it, every thread exactly once", async () => {
		const { items } = await notified(COUNT);
		const wakes = undeliveredWakes(items, NOW);
		expect(wakes.length).toBeGreaterThan(1);
		expect(new Set(wakes.map((w) => w.deliveryId)).size).toBe(wakes.length);
		let listed = 0;
		for (const [i, w] of wakes.entries()) {
			const bytes = encodedSendBytes(w.message, w.deliveryId);
			expect(bytes).toBeLessThanOrEqual(LIST_WAKE_MAX_BYTES);
			expect(bytes).toBeLessThan(TRANSFER_DIGEST_MAX_BYTES);
			const here = w.message.match(/\(threadId mcp:launch:t\d+\)/g)?.length ?? 0;
			expect(w.message).toStartWith(`[chamberlain] undelivered: part ${i + 1} of ${wakes.length}. ${here} thread`);
			expect(w.message).toContain("Resend each one.");
			listed += here;
		}
		expect(listed).toBe(COUNT);
		const all = wakes.map((w) => w.message).join("\n");
		for (let i = 0; i < COUNT; i++) expect(all).toContain(`(threadId mcp:launch:t${i})`);
	});

	test("a list that fits is one wake, with the plain delivery id and no part label", async () => {
		const { items } = await notified(3);
		const wakes = undeliveredWakes(items, NOW);
		expect(wakes).toHaveLength(1);
		expect(wakes[0]!.deliveryId).toBe(`undelivered:${NOW}`);
		expect(wakes[0]!.message).toStartWith("[chamberlain] undelivered: 3 threads got a message");
		expect(wakes[0]!.message).toContain(undeliveredText("relay-host", "mcp:launch:t0", hits[0]!.title, "run:0"));
	});

	test("every part enters the outbox in the decision's commit, and a repeat writes nothing", async () => {
		const { store, items } = await notified(COUNT);
		const outbox = createOutbox({ store, log: () => {}, now: () => NOW });
		const wakes = undeliveredWakes(items, NOW).map((w) => ({ ...w, meta: { kind: "sweep" } }));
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
