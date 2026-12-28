import { expect, test } from "bun:test";
import { memStore } from "../../testing/store.ts";
import { releaseWake } from "./steward-discharge.ts";

test("operator release cannot attach a receipt to a reused outbox rowid", () => {
	const store = memStore();
	const finishedAt = 100;
	const pruneBefore = finishedAt + 1;
	store.wakes.enqueue({ deliveryId: "old-wake", message: "old", queuedAt: finishedAt, receiver: "desk" });
	const oldId = store.wakes.find("old-wake")!.id;
	store.wakes.finish(oldId, "delivered", finishedAt);

	const releaseStore = {
		...store,
		tx: <T>(fn: () => T): T => {
			// Simulate another writer committing just before the release takes the write lock.
			expect(store.wakes.prune(pruneBefore)).toBe(1);
			store.wakes.enqueue({ deliveryId: "new-wake", message: "new", queuedAt: pruneBefore });
			expect(store.wakes.find("new-wake")?.id).toBe(oldId);
			return store.tx(fn);
		},
	};
	const released = releaseWake(releaseStore, "old-wake", pruneBefore);
	expect(store.steward.receiptFor(oldId)).toBeUndefined();
	expect(released).toBe(false);
});
