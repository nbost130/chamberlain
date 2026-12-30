import { describe, expect, test } from "bun:test";
import { createFakeAdapter } from "../../testing/fake-adapter.ts";
import { fleetThread as th, UTC_NIGHT, useFleetReplenishFixtures } from "../../testing/fleet-replenish-fixtures.ts";
import { memStore } from "../../testing/store.ts";
import type { FleetReplenishConfig } from "../config/fleet-replenish-config.ts";
import { createOutbox } from "../delivery/deliver.ts";
import { createEngine } from "./engine.ts";
import { createFleetReplenish, FLEET_REPLENISH_KIND, FLEET_REPLENISH_STATE } from "./engine-fleet-replenish.ts";

const { harness } = useFleetReplenishFixtures(createEngine);

const nightCfg = (over: Partial<FleetReplenishConfig> = {}): FleetReplenishConfig => ({
	enabled: true,
	minActive: 3,
	cooldownMinutes: 30,
	whenAway: true,
	overnightWindow: { start: "22:00", end: "07:00", timezone: "UTC" },
	excludeServers: [],
	excludeProjects: [],
	...over,
});

describe("engine fleet replenishment gating and safety", () => {
	test("respects Steward busy/quiet gate and avoids piling up a second wake while one is held", async () => {
		const h = harness({ now: UTC_NIGHT, fleetReplenish: nightCfg() });
		h.primary.setBusy("busy");
		h.primary.emit({ kind: "state", thread: th("b1", "running") });

		await h.engine.tick();
		await h.engine.relay.pass();
		expect(h.primary.wakes).toHaveLength(0);
		expect(h.store.wakes.held(null).filter((x) => x.kind === FLEET_REPLENISH_KIND)).toHaveLength(1);

		h.clock.t = UTC_NIGHT + 40 * 60_000;
		await h.engine.tick();
		expect(h.store.wakes.held(null).filter((x) => x.kind === FLEET_REPLENISH_KIND)).toHaveLength(1);

		h.primary.setBusy("idle");
		await h.engine.relay.pass();
		expect(h.primary.wakes).toHaveLength(1);
		expect(h.primary.wakes[0]!.message).toContain("[chamberlain] fleet-low:");
	});

	test("deduplicates by deliveryId in the outbox and logs already-queued once per bucket if state is cleared", async () => {
		const h = harness({ now: UTC_NIGHT, fleetReplenish: nightCfg({ minActive: 4, cooldownMinutes: 45 }) });
		await h.engine.tick();
		await h.engine.relay.pass();
		expect(h.primary.wakes).toHaveLength(1);

		h.store.state.set(FLEET_REPLENISH_STATE, {});
		h.clock.t = UTC_NIGHT + 60_000;
		await h.engine.tick();
		await h.engine.tick();
		await h.engine.relay.pass();
		expect(h.primary.wakes).toHaveLength(1);
		expect(h.events.filter((e) => e.event === "fleet-replenish" && e.reason === "already-queued")).toHaveLength(1);
	});

	test("connected-before-snapshot fails closed; empty complete snapshot wakes cleanly", async () => {
		const main = createFakeAdapter({ synced: false });
		const h = harness({
			now: UTC_NIGHT,
			servers: [{ name: "main", adapter: main }],
			fleetReplenish: nightCfg({ minActive: 2 }),
		});
		await h.engine.tick();
		await h.engine.relay.pass();
		expect(main.wakes).toHaveLength(0);
		expect(h.store.state.get(FLEET_REPLENISH_STATE)).toBeUndefined();

		main.setSynced(true);
		await h.engine.tick();
		await h.engine.relay.pass();
		expect(main.wakes).toHaveLength(1);
		expect(main.wakes[0]!.message).toContain("0 active top-level builders");
	});

	test("drops held wake when overnight window closes, away ends, or builders recover before Steward goes idle", async () => {
		const nearEnd = Date.parse("2026-12-21T06:59:00Z");
		const cfg = nightCfg();

		// Case 1: held at 06:59 behind busy Steward, then window closes at 10:00 -> dropped, never delivered.
		const h1 = harness({ now: nearEnd, fleetReplenish: cfg });
		h1.primary.setBusy("busy");
		await h1.engine.tick();
		expect(h1.store.wakes.held(null).filter((x) => x.kind === FLEET_REPLENISH_KIND)).toHaveLength(1);

		h1.clock.t = Date.parse("2026-12-21T10:00:00Z");
		h1.primary.setBusy("idle");
		await h1.engine.relay.pass();
		expect(h1.primary.wakes).toHaveLength(0);
		expect(h1.store.wakes.held(null).filter((x) => x.kind === FLEET_REPLENISH_KIND)).toHaveLength(0);

		// Case 2: held at 0 active, then 3 builders start before Steward goes idle -> dropped, never delivered.
		const h2 = harness({ now: UTC_NIGHT, fleetReplenish: cfg });
		h2.primary.setBusy("busy");
		await h2.engine.tick();
		expect(h2.store.wakes.held(null).filter((x) => x.kind === FLEET_REPLENISH_KIND)).toHaveLength(1);

		h2.primary.emit({ kind: "state", thread: th("b1", "running") });
		h2.primary.emit({ kind: "state", thread: th("b2", "running") });
		h2.primary.emit({ kind: "state", thread: th("b3", "running") });
		h2.primary.setBusy("idle");
		await h2.engine.relay.pass();
		expect(h2.primary.wakes).toHaveLength(0);
		expect(h2.store.wakes.held(null).filter((x) => x.kind === FLEET_REPLENISH_KIND)).toHaveLength(0);
	});

	test("cancels a pending fleet-replenish wake if delivery was delayed past gate close", async () => {
		const nearEnd = Date.parse("2026-12-21T06:59:00Z");
		const main = createFakeAdapter({ wakeStatus: () => 503 });
		const h = harness({
			now: nearEnd,
			servers: [{ name: "main", adapter: main }],
			fleetReplenish: nightCfg({ minActive: 2 }),
		});
		await h.engine.tick();
		await h.engine.relay.pass();
		expect(main.wakes).toHaveLength(0);
		expect(h.store.wakes.rows("pending", null).filter((r) => r.kind === FLEET_REPLENISH_KIND)).toHaveLength(1);

		main.setWakeStatus(() => 202);
		h.clock.t = Date.parse("2026-12-21T10:00:00Z");
		await h.engine.relay.pass();
		expect(main.wakes).toHaveLength(0);
		expect(h.store.wakes.rows("pending", null)).toHaveLength(0);
		expect(h.store.wakes.rows("cancelled", null).filter((r) => r.kind === FLEET_REPLENISH_KIND)).toHaveLength(1);
	});

	test("detects an in-flight fleet-replenish wake inside a pending digest or unresolved fresh command", async () => {
		const main = createFakeAdapter({ wakeStatus: () => 503 });
		const h = harness({
			now: UTC_NIGHT,
			servers: [{ name: "main", adapter: main }],
			fleetReplenish: nightCfg({ minActive: 2 }),
		});
		main.setBusy("busy");
		h.store.wakes.hold({ deliveryId: "note:1", message: "note", queuedAt: UTC_NIGHT, kind: "note" });
		await h.engine.tick();
		main.setBusy("idle");
		await h.engine.relay.pass();
		const pending = h.store.wakes.rows("pending", null);
		expect(pending).toHaveLength(1);
		expect(pending[0]!.kind).toBe("digest");
		expect(pending[0]!.members.some((m) => m.kind === FLEET_REPLENISH_KIND)).toBe(true);

		h.clock.t = UTC_NIGHT + 40 * 60_000;
		await h.engine.tick();
		expect(h.store.wakes.held(null).filter((x) => x.kind === FLEET_REPLENISH_KIND)).toHaveLength(0);

		// Cancel the digest and simulate an unresolved fresh command claiming a fleet-low held item.
		h.store.wakes.cancel(pending[0]!.deliveryId, h.clock.t);
		h.store.fresh.claimNews();
		const claimedId = "fleet-low:30m:1";
		h.store.wakes.hold({ deliveryId: claimedId, message: "claimed", queuedAt: h.clock.t, kind: FLEET_REPLENISH_KIND });
		h.store.wakes.enqueue({ deliveryId: "imm:1", message: "urgent", queuedAt: h.clock.t, kind: "needs_input" });
		h.store.fresh.mint({
			commandId: "imm:1#1",
			deliveryId: "imm:1",
			seq: 1,
			threadId: "steward-1",
			gen: 1,
			text: "rendered",
			newsIds: [claimedId],
			createdAt: h.clock.t,
		});
		h.clock.t += 40 * 60_000;
		await h.engine.tick();
		expect(h.store.wakes.held(null).filter((x) => x.kind === FLEET_REPLENISH_KIND)).toHaveLength(0);
	});

	test("a fleet-replenish wake reserved by a webhook attempt is in flight until its carrier ends, and never after", async () => {
		const store = memStore();
		store.fresh.claimNews();
		const clock = { t: UTC_NIGHT };
		const claimedId = "fleet-low:30m:1";
		store.wakes.hold({ deliveryId: claimedId, message: "claimed", queuedAt: clock.t, kind: FLEET_REPLENISH_KIND });
		store.wakes.enqueue({ deliveryId: "imm:1", message: "urgent", queuedAt: clock.t, kind: "needs_input" });
		store.fresh.claimWebhook("imm:1", [claimedId], clock.t);
		const replenish = createFleetReplenish({
			store,
			log: () => {},
			outbox: createOutbox({ store, log: () => {}, now: () => clock.t }),
			conf: "",
			readServers: () => [{ server: "main", ok: true, threads: [] }],
			skip: () => new Set(),
			config: () => nightCfg({ minActive: 2 }),
			now: () => clock.t,
		});
		await replenish.tick();
		expect(store.wakes.held(null)).toEqual([]);
		// The carrier ended without confirming it: a reservation that never clears must not stop every later wake.
		store.wakes.finish(store.wakes.find("imm:1")!.id, "dead_letter", clock.t);
		await replenish.tick();
		expect(store.wakes.held(null).map((h) => h.kind)).toEqual([FLEET_REPLENISH_KIND]);
	});

	test("an unresolved fresh command is in flight only while its wake is pending", async () => {
		const store = memStore();
		store.fresh.claimNews();
		const clock = { t: UTC_NIGHT };
		const claimedId = "fleet-low:30m:1";
		store.wakes.hold({ deliveryId: claimedId, message: "claimed", queuedAt: clock.t, kind: FLEET_REPLENISH_KIND });
		store.wakes.enqueue({ deliveryId: "imm:1", message: "urgent", queuedAt: clock.t, kind: "needs_input" });
		store.fresh.mint({
			commandId: "imm:1#1",
			deliveryId: "imm:1",
			seq: 1,
			threadId: "steward-1",
			gen: 1,
			text: "rendered",
			newsIds: [claimedId],
			createdAt: clock.t,
		});
		const replenish = createFleetReplenish({
			store,
			log: () => {},
			outbox: createOutbox({ store, log: () => {}, now: () => clock.t }),
			conf: "",
			readServers: () => [{ server: "main", ok: true, threads: [] }],
			skip: () => new Set(),
			config: () => nightCfg({ minActive: 2 }),
			now: () => clock.t,
		});
		await replenish.tick();
		expect(store.wakes.held(null)).toEqual([]);
		// The wake ended with the command still unanswered: nothing resumes it, so it must not stop every later wake.
		store.wakes.cancel("imm:1", clock.t);
		await replenish.tick();
		expect(store.wakes.held(null).map((h) => h.kind)).toEqual([FLEET_REPLENISH_KIND]);
	});
});
