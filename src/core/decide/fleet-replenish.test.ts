import { describe, expect, test } from "bun:test";
import { normalizeThread, type ThreadInput } from "../adapter/adapter.ts";
import {
	DEFAULT_FLEET_REPLENISH,
	type FleetReplenishConfig,
	parseFleetReplenish,
} from "../config/fleet-replenish-config.ts";
import {
	activeGate,
	evaluateFleetReplenish,
	type FleetServerSample,
	fleetReplenishDeliveryId,
	isActiveBuilderThread,
	isInOvernightWindow,
} from "./fleet-replenish.ts";

const th = (id: string, status: string, over: Partial<ThreadInput> = {}) =>
	normalizeThread({ id, title: `Thread ${id}`, status, ...over });

const srv = (server: string, threads: ReturnType<typeof th>[] = [], ok = true, error?: string): FleetServerSample => ({
	server,
	ok,
	...(error ? { error } : {}),
	threads,
});

const cfg = (over: Partial<FleetReplenishConfig> = {}): FleetReplenishConfig => ({
	...DEFAULT_FLEET_REPLENISH,
	enabled: true,
	minActive: 4,
	cooldownMinutes: 45,
	whenAway: true,
	overnightWindow: { start: "22:00", end: "07:00", timezone: "UTC" },
	...over,
});

const utc = (iso: string) => Date.parse(iso);

describe("isInOvernightWindow", () => {
	test("handles midnight-crossing window [22:00, 07:00) inclusively at start and exclusively at end", () => {
		const win = { start: "22:00", end: "07:00", timezone: "UTC" };
		expect(isInOvernightWindow(utc("2026-12-20T21:59:00Z"), win)).toBe(false);
		expect(isInOvernightWindow(utc("2026-12-20T22:00:00Z"), win)).toBe(true);
		expect(isInOvernightWindow(utc("2026-12-20T23:59:00Z"), win)).toBe(true);
		expect(isInOvernightWindow(utc("2026-12-21T00:00:00Z"), win)).toBe(true);
		expect(isInOvernightWindow(utc("2026-12-21T06:59:00Z"), win)).toBe(true);
		expect(isInOvernightWindow(utc("2026-12-21T07:00:00Z"), win)).toBe(false);
		expect(isInOvernightWindow(utc("2026-12-21T14:30:00Z"), win)).toBe(false);
	});

	test("handles same-day window [01:00, 06:00)", () => {
		const win = { start: "01:00", end: "06:00", timezone: "UTC" };
		expect(isInOvernightWindow(utc("2026-12-21T00:59:00Z"), win)).toBe(false);
		expect(isInOvernightWindow(utc("2026-12-21T01:00:00Z"), win)).toBe(true);
		expect(isInOvernightWindow(utc("2026-12-21T05:59:00Z"), win)).toBe(true);
		expect(isInOvernightWindow(utc("2026-12-21T06:00:00Z"), win)).toBe(false);
	});

	test("respects explicit IANA timezone including EST vs EDT offsets", () => {
		const win = { start: "22:00", end: "07:00", timezone: "America/New_York" };
		// Winter (UTC-5): 02:30Z is 21:30 EST (closed); 03:00Z is 22:00 EST (open); 12:00Z is 07:00 EST (closed).
		expect(isInOvernightWindow(utc("2026-12-21T02:30:00Z"), win)).toBe(false);
		expect(isInOvernightWindow(utc("2026-12-21T03:00:00Z"), win)).toBe(true);
		expect(isInOvernightWindow(utc("2026-12-21T12:00:00Z"), win)).toBe(false);
		// Summer (UTC-4): 02:00Z is 22:00 EDT (open); 11:00Z is 07:00 EDT (closed).
		expect(isInOvernightWindow(utc("2026-07-15T01:59:00Z"), win)).toBe(false);
		expect(isInOvernightWindow(utc("2026-07-15T02:00:00Z"), win)).toBe(true);
		expect(isInOvernightWindow(utc("2026-07-15T11:00:00Z"), win)).toBe(false);
	});

	test("handles DST spring-forward and fall-back transition nights cleanly", () => {
		const win = { start: "22:00", end: "07:00", timezone: "America/New_York" };
		// Spring forward 2026-03-08: 06:59Z = 01:59 EST (open), 07:00Z = 03:00 EDT (open), 10:59Z = 06:59 EDT (open), 11:00Z = 07:00 EDT (closed).
		expect(isInOvernightWindow(utc("2026-03-08T06:59:00Z"), win)).toBe(true);
		expect(isInOvernightWindow(utc("2026-03-08T07:00:00Z"), win)).toBe(true);
		expect(isInOvernightWindow(utc("2026-03-08T10:59:00Z"), win)).toBe(true);
		expect(isInOvernightWindow(utc("2026-03-08T11:00:00Z"), win)).toBe(false);
		// Fall back 2026-11-01: 05:30Z = 01:30 EDT (open), 06:30Z = 01:30 EST (open), 11:59Z = 06:59 EST (open), 12:00Z = 07:00 EST (closed).
		expect(isInOvernightWindow(utc("2026-11-01T05:30:00Z"), win)).toBe(true);
		expect(isInOvernightWindow(utc("2026-11-01T06:30:00Z"), win)).toBe(true);
		expect(isInOvernightWindow(utc("2026-11-01T11:59:00Z"), win)).toBe(true);
		expect(isInOvernightWindow(utc("2026-11-01T12:00:00Z"), win)).toBe(false);
	});

	test("uses defaultTimezone when window omits timezone", () => {
		const win = { start: "22:00", end: "07:00" };
		expect(isInOvernightWindow(utc("2026-12-21T03:00:00Z"), win, "America/New_York")).toBe(true);
		expect(isInOvernightWindow(utc("2026-12-21T03:00:00Z"), win, "UTC")).toBe(true);
		expect(isInOvernightWindow(utc("2026-12-21T15:00:00Z"), win, "America/New_York")).toBe(false);
	});
});

describe("activeGate", () => {
	test("reports away, overnight, away+overnight, or undefined during active daytime", () => {
		const c = cfg();
		expect(activeGate(c, utc("2026-12-20T14:00:00Z"), false)).toBeUndefined();
		expect(activeGate(c, utc("2026-12-20T14:00:00Z"), true)).toBe("away");
		expect(activeGate(c, utc("2026-12-20T23:00:00Z"), false)).toBe("overnight");
		expect(activeGate(c, utc("2026-12-20T23:00:00Z"), true)).toBe("away+overnight");
		expect(activeGate(cfg({ whenAway: false }), utc("2026-12-20T14:00:00Z"), true)).toBeUndefined();
		expect(activeGate(cfg({ overnightWindow: undefined }), utc("2026-12-20T23:00:00Z"), false)).toBeUndefined();
	});
});

describe("isActiveBuilderThread", () => {
	test("counts only top-level LIVE non-excluded active threads", () => {
		const skip = new Set(["steward-1", "decisions-1"]);
		const skipProjects = new Set(["proj-excluded", "Ops"]);
		for (const status of ["running", "waiting", "starting", "queued", "preparing"])
			expect(isActiveBuilderThread(th("b1", status), skip, skipProjects)).toBe(true);
		for (const status of ["idle", "completed", "interrupted", "failed"])
			expect(isActiveBuilderThread(th("b2", status), skip, skipProjects)).toBe(false);
		expect(isActiveBuilderThread(th("child", "running", { parentThreadId: "b1" }), skip, skipProjects)).toBe(false);
		expect(isActiveBuilderThread(th("arch", "running", { archived: true }), skip, skipProjects)).toBe(false);
		expect(isActiveBuilderThread(th("set", "running", { settled: true }), skip, skipProjects)).toBe(false);
		expect(isActiveBuilderThread(th("snz", "running", { snoozed: true }), skip, skipProjects)).toBe(false);
		expect(isActiveBuilderThread(th("steward-1", "running"), skip, skipProjects)).toBe(false);
		expect(isActiveBuilderThread(th("p1", "running", { projectId: "proj-excluded" }), skip, skipProjects)).toBe(false);
		expect(isActiveBuilderThread(th("p2", "running", { project: "Ops" }), skip, skipProjects)).toBe(false);
		expect(
			isActiveBuilderThread(th("p3", "running", { projectId: "proj-ok", project: "Core" }), skip, skipProjects),
		).toBe(true);
	});
});

describe("evaluateFleetReplenish", () => {
	test("disabled by default — never wakes even when away with zero builders", () => {
		const d = evaluateFleetReplenish({
			config: parseFleetReplenish(undefined),
			now: utc("2026-12-20T23:00:00Z"),
			away: true,
			servers: [srv("main", [])],
		});
		expect(d).toEqual({ wake: false, reason: "disabled", minActive: 4 });
	});

	test("suppresses strictly during active daytime when not away", () => {
		const d = evaluateFleetReplenish({
			config: cfg(),
			now: utc("2026-12-20T14:00:00Z"),
			away: false,
			servers: [srv("main", [])],
		});
		expect(d).toEqual({ wake: false, reason: "gate-closed", minActive: 4 });
	});

	test("fires slim [fleet-low] wake when away during daytime and active count is below floor", () => {
		const now = utc("2026-12-20T14:00:00Z");
		const d = evaluateFleetReplenish({
			config: cfg({ targetActive: 6 }),
			now,
			away: true,
			skipThreads: new Set(["steward-1"]),
			servers: [
				srv("main", [
					th("steward-1", "running"),
					th("b1", "running"),
					th("b1-child", "running", { parentThreadId: "b1" }),
					th("b2", "idle"),
				]),
				srv("worker-a", [th("b3", "waiting"), th("b4", "completed")]),
			],
		});
		expect(d.wake).toBe(true);
		if (!d.wake) return;
		expect(d.gate).toBe("away");
		expect(d.active).toBe(2);
		expect(d.minActive).toBe(4);
		expect(d.targetActive).toBe(6);
		expect(d.perServer).toEqual([
			{ server: "main", active: 1 },
			{ server: "worker-a", active: 1 },
		]);
		expect(d.deliveryId).toBe(fleetReplenishDeliveryId(now, 45));
		expect(d.message).toContain(
			"[chamberlain] fleet-low: 2 active top-level builders (floor: 4, target: 6; gate: away).",
		);
		expect(d.message).toContain("Per-server active: main=1, worker-a=1.");
	});

	test("skips when active count meets or exceeds floor", () => {
		const d = evaluateFleetReplenish({
			config: cfg({ minActive: 3 }),
			now: utc("2026-12-20T23:30:00Z"),
			away: false,
			servers: [srv("main", [th("b1", "running"), th("b2", "queued")]), srv("worker-a", [th("b3", "preparing")])],
		});
		expect(d).toMatchObject({ wake: false, reason: "above-floor", gate: "overnight", active: 3, minActive: 3 });
	});

	test("fails closed on partial server read error instead of counting unreachable server as 0", () => {
		const d = evaluateFleetReplenish({
			config: cfg(),
			now: utc("2026-12-20T23:30:00Z"),
			away: true,
			servers: [srv("main", []), srv("worker-a", [], false, "disconnected")],
		});
		expect(d).toEqual({
			wake: false,
			reason: "server-error",
			gate: "away+overnight",
			minActive: 4,
			failedServers: [{ server: "worker-a", error: "disconnected" }],
		});
	});

	test("ignores unreachable server when listed in excludeServers, and fails closed if all servers are excluded", () => {
		const d = evaluateFleetReplenish({
			config: cfg({ excludeServers: ["laptop"] }),
			now: utc("2026-12-20T23:30:00Z"),
			away: false,
			servers: [srv("main", [th("b1", "running")]), srv("laptop", [], false, "disconnected")],
		});
		expect(d.wake).toBe(true);
		if (d.wake) expect(d.perServer).toEqual([{ server: "main", active: 1 }]);

		const none = evaluateFleetReplenish({
			config: cfg({ excludeServers: ["main"] }),
			now: utc("2026-12-20T23:30:00Z"),
			away: false,
			servers: [srv("main", [])],
		});
		expect(none).toEqual({ wake: false, reason: "no-servers", gate: "overnight", minActive: 4 });
	});

	test("enforces cooldown window and suppresses when an earlier wake is still in flight", () => {
		const first = utc("2026-12-20T23:00:00Z");
		const inCooldown = evaluateFleetReplenish({
			config: cfg({ cooldownMinutes: 45 }),
			now: first + 44 * 60_000,
			away: true,
			lastWakeAt: first,
			servers: [srv("main", [])],
		});
		expect(inCooldown).toMatchObject({
			wake: false,
			reason: "cooldown",
			remainingCooldownMs: 60_000,
		});

		const inFlight = evaluateFleetReplenish({
			config: cfg({ cooldownMinutes: 45 }),
			now: first + 60 * 60_000,
			away: true,
			lastWakeAt: first,
			inFlight: true,
			servers: [srv("main", [])],
		});
		expect(inFlight).toMatchObject({ wake: false, reason: "in-flight" });

		const due = evaluateFleetReplenish({
			config: cfg({ cooldownMinutes: 45 }),
			now: first + 45 * 60_000,
			away: true,
			lastWakeAt: first,
			servers: [srv("main", [])],
		});
		expect(due.wake).toBe(true);
		if (due.wake) expect(due.deliveryId).not.toBe(fleetReplenishDeliveryId(first, 45));
	});

	test("tolerates small clock jitter while expiring cooldown after a large backward clock jump", () => {
		const now = utc("2026-12-20T23:00:00Z");
		// 30s in the future (small NTP skew): stays in cooldown.
		const smallSkew = evaluateFleetReplenish({
			config: cfg({ cooldownMinutes: 45 }),
			now,
			away: true,
			lastWakeAt: now + 30_000,
			servers: [srv("main", [])],
		});
		expect(smallSkew).toMatchObject({ wake: false, reason: "cooldown" });

		// 1 year in the future (backward clock jump): expires cooldown rather than silencing forever.
		const bigJump = evaluateFleetReplenish({
			config: cfg({ cooldownMinutes: 45 }),
			now,
			away: true,
			lastWakeAt: now + 365 * 86_400_000,
			servers: [srv("main", [])],
		});
		expect(bigJump.wake).toBe(true);
	});
});
