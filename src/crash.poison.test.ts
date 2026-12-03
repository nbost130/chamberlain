/** crash, continued: a wake whose send never begins (poison). See crash.test.ts for the overview. */

import { describe, expect, test } from "bun:test";
import {
	accepted,
	daemon,
	daemonArgs,
	diedAt,
	outbox,
	registerCrashHooks,
	rows,
	TIMEOUT,
	type World,
	wakes,
	world,
} from "./testing/crash-fixtures.ts";

registerCrashHooks();

// ---- a wake that kills the daemon every time (#155) ------------------------------------------------

describe("poison wake: a wake whose send never begins kills the daemon on every start", () => {
	const ID = "Q-poison1",
		DELIVERY = "answer:item:Q-poison1",
		HEALTHY = "answer:item:Q-healthy1";
	const alarmKeys = (w: World) =>
		rows(w, "SELECT dedup_key FROM items WHERE source = 'alarm'")
			.map((r) => String(r.dedup_key))
			.join(" ");

	/** The daemon is killed after the count, before the POST, on `kills` starts in a row. */
	async function killed(kills: number, extra: Record<string, string>) {
		const w = await world(ID);
		w.store.wakes.enqueue({ deliveryId: DELIVERY, message: `[chamberlain] answer: item ${ID}`, queuedAt: Date.now() });
		for (let i = 0; i < kills; i++) await diedAt(w.spawn(daemonArgs, "attempt-counted", extra), "attempt-counted");
		return w;
	}

	test(
		"on the ledger (fresh context on): the third start in a row that dies before its send makes it a poison wake, with one alarm, and a healthy wake behind it goes",
		async () => {
			const extra = { CHAMBERLAIN_FRESH_CONTEXT: "threshold" };
			const w = await killed(3, extra);
			// every restart gives the unstarted attempt back, so the count never grows past the one in flight
			expect(outbox(w)).toEqual([{ delivery_id: DELIVERY, status: "pending", attempts: 1 }]);
			expect(accepted).toHaveLength(0);
			w.store.wakes.enqueue({
				deliveryId: HEALTHY,
				message: "[chamberlain] answer: item Q-healthy1",
				queuedAt: Date.now() + 1,
			});
			await daemon(w, () => outbox(w).every((r) => r.status !== "pending"), extra);
			expect(outbox(w)).toEqual([
				{ delivery_id: DELIVERY, status: "dead_letter", attempts: 0 },
				{ delivery_id: HEALTHY, status: "delivered", attempts: 1 },
			]);
			expect(accepted.map((a) => a.deliveryId)).toEqual([HEALTHY]);
			const keys = alarmKeys(w);
			expect(keys).toContain("wake-crashing");
			expect(keys.match(/wake-crashing/g)).toHaveLength(1);
		},
		TIMEOUT,
	);

	test(
		"on the ledger, the bound is three: two kills in a row make no poison wake",
		async () => {
			const extra = { CHAMBERLAIN_FRESH_CONTEXT: "threshold" };
			const w = await killed(2, extra);
			await daemon(w, () => accepted.length > 0, extra);
			wakes(ID, DELIVERY);
			expect(outbox(w)).toEqual([{ delivery_id: DELIVERY, status: "delivered", attempts: 1 }]);
		},
		TIMEOUT,
	);

	test(
		"with fresh context off it is main's bound to the byte: three kills spend three attempts, ZERO POSTs, and the dead letter has the usual alarm",
		async () => {
			const w = await killed(3, {});
			expect(outbox(w)).toEqual([{ delivery_id: DELIVERY, status: "pending", attempts: 3 }]);
			await daemon(w, () => outbox(w)[0]?.status === "dead_letter");
			expect(accepted).toHaveLength(0);
			expect(outbox(w)).toEqual([{ delivery_id: DELIVERY, status: "dead_letter", attempts: 3 }]);
			expect(alarmKeys(w)).toContain("wake-dead-letter");
			expect(alarmKeys(w)).not.toContain("wake-crashing");
		},
		TIMEOUT,
	);
});
