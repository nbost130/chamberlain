/** The prepare-pr wake against the relay's byte bound: a long list goes as several parts, and no finding is lost. */
import { describe, expect, test } from "bun:test";
import { memStore } from "../../testing/store.ts";
import { LIST_WAKE_MAX_BYTES } from "../decide/list-wake.ts";
import { createOutbox } from "../delivery/deliver.ts";
import { preparePrWakes } from "../prepare-pr/wake.ts";
import { encodedSendBytes, TRANSFER_DIGEST_MAX_BYTES } from "../steward/steward-types.ts";

const COUNT = 250;
const NOW = 1_800_000_000_000;
const localHead = (n: number, part: string) =>
	`[chamberlain] prepare-pr: ${part}${n} parked no-mistakes run${n === 1 ? "" : "s"}.`;
const hostsHead = (n: number, part: string) =>
	`[chamberlain] prepare-pr on other hosts: ${part}${n} finding${n === 1 ? "" : "s"}.`;

/** Long multibyte branch names: enough that a few hundred findings overflow one wake. */
const items = Array.from({ length: COUNT }, (_, i) => ({
	dedupKey: `prepare-pr:RUN${i}:review:awaiting_approval:abc12345`,
	payload: {
		text: `my-repo branch ${"機能追加ブランチ名".repeat(8)}-${i} runId RUN${i} head abc12345 parked at review awaiting_approval for 960s`,
	},
}));

describe("the prepare-pr wake stays under the relay byte bound", () => {
	test.each([
		["prepare-pr", localHead, "parked no-mistakes run"],
		["prepare-pr-hosts", hostsHead, "finding"],
	] as const)(
		"%s: a list far over the bound is split, every part under it, every finding exactly once",
		(prefix, head, noun) => {
			const wakes = preparePrWakes(items, NOW, prefix, head);
			expect(wakes.length).toBeGreaterThan(1);
			expect(new Set(wakes.map((w) => w.deliveryId)).size).toBe(wakes.length);
			let listed = 0;
			for (const [i, w] of wakes.entries()) {
				const bytes = encodedSendBytes(w.message, w.deliveryId);
				expect(bytes).toBeLessThanOrEqual(LIST_WAKE_MAX_BYTES);
				expect(bytes).toBeLessThan(TRANSFER_DIGEST_MAX_BYTES);
				const here = w.message.match(/runId RUN\d+/g)?.length ?? 0;
				expect(w.message).toContain(`part ${i + 1} of ${wakes.length}. ${here} ${noun}`);
				listed += here;
			}
			expect(listed).toBe(COUNT);
			const all = wakes.map((w) => w.message).join("\n");
			for (let i = 0; i < COUNT; i++) expect(all).toContain(`runId RUN${i} `);
		},
	);

	test("a list that fits is one wake, with the plain delivery id and no part label", () => {
		const wakes = preparePrWakes(items.slice(0, 3), NOW, "prepare-pr", localHead);
		expect(wakes).toHaveLength(1);
		expect(wakes[0]!.deliveryId).toBe(`prepare-pr:${NOW}`);
		expect(wakes[0]!.message).toStartWith("[chamberlain] prepare-pr: 3 parked no-mistakes runs.");
	});

	test("every part enters the outbox in the decision's commit, and a repeat writes nothing", () => {
		const store = memStore();
		const outbox = createOutbox({ store, log: () => {}, now: () => NOW });
		const wakes = preparePrWakes(items, NOW, "prepare-pr", localHead).map((w) => ({ ...w, meta: { kind: "sweep" } }));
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
