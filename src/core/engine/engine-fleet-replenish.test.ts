import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeAdapter } from "../../testing/fake-adapter.ts";
import {
	fleetThread as th,
	UTC_DAY,
	UTC_NIGHT,
	useFleetReplenishFixtures,
} from "../../testing/fleet-replenish-fixtures.ts";
import { classifyPrompt } from "../steward/steward-segments.ts";
import { openStore } from "../store/sqlite-store.ts";
import { createEngine } from "./engine.ts";
import { FLEET_REPLENISH_KIND, FLEET_REPLENISH_STATE, type FleetReplenishState } from "./engine-fleet-replenish.ts";

const { harness, trackDir, trackStore } = useFleetReplenishFixtures(createEngine);

describe("engine fleet replenishment", () => {
	test("disabled by default — never wakes even when away and empty", async () => {
		const h = harness({ now: UTC_NIGHT });
		h.store.away.enter({ enteredAt: new Date(UTC_NIGHT).toISOString(), words: "away for the night" });
		await h.engine.tick();
		await h.engine.relay.pass();
		expect(h.primary.wakes).toHaveLength(0);
	});

	test("suppresses during daytime when not away, wakes when overnight or away, and persists cooldown across restart", async () => {
		const root = trackDir(mkdtempSync(join(tmpdir(), "chamberlain-fleet-db-")));
		const dbPath = join(root, "chamberlain.db");
		const store1 = trackStore(openStore(dbPath));

		const configDoc = {
			schemaVersion: 1,
			fleetReplenish: {
				enabled: true,
				minActive: 4,
				targetActive: 5,
				cooldownMinutes: 45,
				whenAway: true,
				overnightWindow: { start: "22:00", end: "07:00", timezone: "UTC" },
				excludeProjects: ["proj-ignore"],
			},
		};

		const h1 = harness({ now: UTC_DAY, store: store1, configDoc });
		h1.primary.emit({ kind: "state", thread: th("steward-1", "running") });
		h1.primary.emit({ kind: "state", thread: th("b1", "running") });
		h1.primary.emit({ kind: "state", thread: th("b-ignored", "running", { projectId: "proj-ignore" }) });

		// Daytime & not away: strictly suppressed.
		await h1.engine.tick();
		await h1.engine.relay.pass();
		expect(h1.primary.wakes).toHaveLength(0);

		// Away during daytime while Steward is running: Steward is excluded from builder count (active=1 < 4) and wake is held.
		store1.away.enter({ enteredAt: new Date(UTC_DAY).toISOString(), words: "stepping away" });
		await h1.engine.tick();
		await h1.engine.relay.pass();
		expect(h1.primary.wakes).toHaveLength(0);
		expect(store1.wakes.held(null).filter((x) => x.kind === FLEET_REPLENISH_KIND)).toHaveLength(1);

		// Once Steward goes idle, the held wake delivers cleanly.
		h1.primary.emit({ kind: "state", thread: th("steward-1", "idle") });
		await h1.engine.relay.pass();
		expect(h1.primary.wakes).toHaveLength(1);
		const wake = h1.primary.wakes[0]!;
		expect(wake.message).toContain(
			"[chamberlain] fleet-low: 1 active top-level builder (floor: 4, target: 5; gate: away).",
		);
		expect(wake.message).toContain("Per-server active: main=1.");
		expect(classifyPrompt(wake.message)?.kind).toBe("fleet-low");
		expect(store1.state.get<FleetReplenishState>(FLEET_REPLENISH_STATE)).toEqual({
			lastWakeAt: UTC_DAY,
			deliveryId: wake.deliveryId,
		});
		expect(h1.events.some((e) => e.event === "fleet-replenish" && e.action === "wake" && e.gate === "away")).toBe(true);

		// 20 minutes later after daemon restart on the same SQLite store: cooldown still holds.
		await h1.engine.stop();
		store1.close();

		const store2 = trackStore(openStore(dbPath));
		const h2 = harness({ now: UTC_DAY + 20 * 60_000, store: store2, configDoc });
		h2.primary.emit({ kind: "state", thread: th("b1", "running") });
		await h2.engine.tick();
		await h2.engine.relay.pass();
		expect(h2.primary.wakes).toHaveLength(0);

		// Advance past 45-minute cooldown: wakes again with a new delivery ID.
		h2.clock.t = UTC_DAY + 45 * 60_000;
		await h2.engine.tick();
		await h2.engine.relay.pass();
		expect(h2.primary.wakes).toHaveLength(1);
		expect(h2.primary.wakes[0]!.deliveryId).not.toBe(wake.deliveryId);
	});

	test("fails closed on partial server disconnect and reconnect before sync, logging once per outage episode", async () => {
		const main = createFakeAdapter();
		const worker = createFakeAdapter();
		const h = harness({
			now: UTC_NIGHT,
			servers: [
				{ name: "main", adapter: main },
				{ name: "worker-a", adapter: worker },
			],
			fleetReplenish: {
				enabled: true,
				minActive: 4,
				cooldownMinutes: 45,
				whenAway: true,
				overnightWindow: { start: "22:00", end: "07:00", timezone: "UTC" },
				excludeServers: [],
				excludeProjects: [],
			},
		});
		main.emit({ kind: "state", thread: th("b1", "running") });
		worker.setConnected(false);

		// Two consecutive ticks while worker-a is disconnected: no wake, single skip log line for the episode.
		await h.engine.tick();
		await h.engine.tick();
		await h.engine.relay.pass();
		expect(main.wakes).toHaveLength(0);
		const skips = h.events.filter((e) => e.event === "fleet-replenish" && e.reason === "server-error");
		expect(skips).toHaveLength(1);
		expect(skips[0]).toMatchObject({ action: "skip", gate: "overnight", failedServers: 1 });

		// Reconnecting without a completed snapshot still fails closed until synced.
		worker.setConnected(true);
		await h.engine.tick();
		await h.engine.relay.pass();
		expect(main.wakes).toHaveLength(0);

		// Once worker-a finishes syncing its snapshot with 1 active builder (total 2 < 4), replenishment wakes cleanly.
		worker.emit({ kind: "state", thread: th("b2", "starting") });
		worker.setSynced(true);
		await h.engine.tick();
		await h.engine.relay.pass();
		expect(main.wakes).toHaveLength(1);
		expect(main.wakes[0]!.message).toContain("Per-server active: main=1, worker-a=1.");
	});

	test("excluded disconnected server does not block replenishment on reachable servers", async () => {
		const main = createFakeAdapter();
		const laptop = createFakeAdapter();
		const h = harness({
			now: UTC_NIGHT,
			servers: [
				{ name: "main", adapter: main },
				{ name: "laptop", adapter: laptop },
			],
			fleetReplenish: {
				enabled: true,
				minActive: 2,
				cooldownMinutes: 45,
				whenAway: true,
				overnightWindow: { start: "22:00", end: "07:00", timezone: "UTC" },
				excludeServers: ["laptop"],
				excludeProjects: [],
			},
		});
		laptop.setConnected(false);
		main.emit({ kind: "state", thread: th("b1", "running") });
		await h.engine.tick();
		await h.engine.relay.pass();
		expect(main.wakes).toHaveLength(1);
		expect(main.wakes[0]!.message).toContain("Per-server active: main=1.");
	});
});
