/**
 * Pure decision logic for the opt-in overnight / AFK-gated low-watermark fleet replenishment wake
 * (src/core/engine/engine-fleet-replenish.ts).
 *
 * Strictly gated: never fires outside an active away posture or configured overnight window.
 * Fails closed when any included server is disconnected or errors while reading threads.
 */

import type { ThreadState } from "../adapter/adapter.ts";
import {
	type FleetReplenishConfig,
	type OvernightWindow,
	parseClockMinutes,
} from "../config/fleet-replenish-config.ts";
import { fleetLowWake } from "../messages.ts";
import { LIVE } from "./decide.ts";

export type FleetGate = "away" | "overnight" | "away+overnight";

export type FleetServerSample = {
	server: string;
	/** False when the server is disconnected, errored, or its threads could not be read. */
	ok: boolean;
	error?: string;
	threads: readonly ThreadState[];
};

type FleetServerCount = { server: string; active: number };

type FleetReplenishSkipReason =
	| "disabled"
	| "gate-closed"
	| "no-servers"
	| "server-error"
	| "above-floor"
	| "in-flight"
	| "cooldown";

export type FleetReplenishInput = {
	config: FleetReplenishConfig;
	/** Current epoch milliseconds (injected clock for deterministic tests). */
	now: number;
	/** True when the operator is currently in away/AFK posture (`away` table active via `afk enter`). */
	away: boolean;
	/** Live thread snapshots/states across configured servers. */
	servers: readonly FleetServerSample[];
	/** Thread IDs never counted as builders (Steward, Decisions, Alert Desk, `exclude`). */
	skipThreads?: ReadonlySet<string>;
	/** Persisted timestamp (epoch ms) of the last fleet-replenish wake, when one has fired before. */
	lastWakeAt?: number;
	/** True when a fleet-replenish wake is already pending or held in the outbox. */
	inFlight?: boolean;
	/** Fallback IANA time zone when `overnightWindow.timezone` is omitted (defaults to host local zone). */
	defaultTimezone?: string;
};

export type FleetReplenishDecision =
	| {
			wake: true;
			reason: "below-floor";
			gate: FleetGate;
			active: number;
			minActive: number;
			targetActive?: number;
			perServer: FleetServerCount[];
			deliveryId: string;
			message: string;
	  }
	| {
			wake: false;
			reason: FleetReplenishSkipReason;
			gate?: FleetGate;
			active?: number;
			minActive: number;
			perServer?: FleetServerCount[];
			failedServers?: { server: string; error: string }[];
			remainingCooldownMs?: number;
	  };

function hostTimezone(): string {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
	} catch {
		return "UTC";
	}
}

/** Pure: local minutes since midnight (0..1439) for `now` in `timezone`. */
function localMinutesOfDay(now: number, timezone: string): number {
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: timezone,
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).formatToParts(new Date(now));
	let hour = 0;
	let minute = 0;
	for (const p of parts) {
		if (p.type === "hour") hour = Number(p.value);
		else if (p.type === "minute") minute = Number(p.value);
	}
	return (hour === 24 ? 0 : hour) * 60 + minute;
}

/**
 * Pure: true when `now` falls inside `[start, end)` in local wall-clock time.
 * Supports windows that cross midnight (`start > end`, e.g. `22:00` to `07:00`) as well as same-day windows (`01:00` to `06:00`).
 */
export function isInOvernightWindow(now: number, window: OvernightWindow, defaultTimezone?: string): boolean {
	const tz = window.timezone ?? defaultTimezone ?? hostTimezone();
	const cur = localMinutesOfDay(now, tz);
	const start = parseClockMinutes(window.start);
	const end = parseClockMinutes(window.end);
	if (start < end) return cur >= start && cur < end;
	if (start > end) return cur >= start || cur < end;
	return false;
}

/** Pure: which replenishment gate is currently open, or undefined when replenishment is closed (e.g. active daytime). */
export function activeGate(
	config: FleetReplenishConfig,
	now: number,
	away: boolean,
	defaultTimezone?: string,
): FleetGate | undefined {
	const awayOpen = config.whenAway && away;
	const overnightOpen =
		config.overnightWindow !== undefined && isInOvernightWindow(now, config.overnightWindow, defaultTimezone);
	if (awayOpen && overnightOpen) return "away+overnight";
	if (awayOpen) return "away";
	if (overnightOpen) return "overnight";
	return undefined;
}

/**
 * Pure: true when a thread counts as an active top-level builder thread.
 * Active statuses match `LIVE` (`running`, `waiting`, `starting`, `queued`, `preparing`), top-level only (`parentThreadId === null`),
 * not archived/settled/snoozed, not in `skipThreads` (Steward, Decisions, Alert Desk, `exclude`), and not in an excluded project.
 */
export function isActiveBuilderThread(
	th: ThreadState,
	skipThreads: ReadonlySet<string>,
	excludeProjects: ReadonlySet<string>,
): boolean {
	if (th.parentThreadId !== null) return false;
	if (th.archived || th.settled || th.snoozed) return false;
	if (!LIVE.has(th.status)) return false;
	if (skipThreads.has(th.id)) return false;
	if (excludeProjects.size > 0) {
		if (th.projectId && excludeProjects.has(th.projectId)) return false;
		if (th.project && excludeProjects.has(th.project)) return false;
	}
	return true;
}

/** Same clock-skew tolerance as hold.ts: a timestamp further in the future means the clock jumped back, so cooldown expires instead of silencing forever. */
const CLOCK_SKEW_MS = 60_000;

/** Pure: remaining cooldown milliseconds, or undefined when not cooling down (including after a large backward clock jump). */
export function remainingFleetCooldownMs(
	now: number,
	lastWakeAt: number | undefined,
	cooldownMs: number,
): number | undefined {
	if (lastWakeAt === undefined) return undefined;
	const elapsed = now - lastWakeAt;
	if (elapsed < -CLOCK_SKEW_MS || elapsed >= cooldownMs) return undefined;
	return Math.max(0, lastWakeAt + cooldownMs - now);
}

/** Pure: deterministic delivery ID bucketed by the configured cooldown window so duplicate evaluations deduplicate in the outbox. */
export function fleetReplenishDeliveryId(now: number, cooldownMinutes: number): string {
	const cooldownMs = cooldownMinutes * 60_000;
	const bucket = Math.floor(now / cooldownMs);
	return `fleet-low:${cooldownMinutes}m:${bucket}`;
}

function countByServer(
	included: readonly FleetServerSample[],
	skipThreads: ReadonlySet<string>,
	excludeProjects: ReadonlySet<string>,
): { perServer: FleetServerCount[]; active: number } {
	let active = 0;
	const perServer = included.map((srv) => {
		let count = 0;
		for (const th of srv.threads) if (isActiveBuilderThread(th, skipThreads, excludeProjects)) count++;
		active += count;
		return { server: srv.server, active: count };
	});
	return { perServer, active };
}

/** Pure: evaluates whether the daemon should emit a `[fleet-low]` replenishment wake right now. */
export function evaluateFleetReplenish(input: FleetReplenishInput): FleetReplenishDecision {
	const { config, now, away, servers, lastWakeAt, inFlight, defaultTimezone } = input;
	if (!config.enabled) return { wake: false, reason: "disabled", minActive: config.minActive };

	const gate = activeGate(config, now, away, defaultTimezone);
	if (!gate) return { wake: false, reason: "gate-closed", minActive: config.minActive };

	const excludedServers = new Set(config.excludeServers);
	const included = servers.filter((s) => !excludedServers.has(s.server));
	if (included.length === 0) return { wake: false, reason: "no-servers", gate, minActive: config.minActive };

	const failedServers = included
		.filter((s) => !s.ok)
		.map((s) => ({ server: s.server, error: s.error ?? "unreachable" }));
	if (failedServers.length > 0)
		return { wake: false, reason: "server-error", gate, minActive: config.minActive, failedServers };

	const skipThreads = input.skipThreads ?? new Set<string>();
	const excludeProjects = new Set(config.excludeProjects);
	const { perServer, active } = countByServer(included, skipThreads, excludeProjects);
	const base = { gate, active, minActive: config.minActive, perServer };

	if (active >= config.minActive) return { wake: false, reason: "above-floor", ...base };
	if (inFlight) return { wake: false, reason: "in-flight", ...base };

	const remainingCooldownMs = remainingFleetCooldownMs(now, lastWakeAt, config.cooldownMinutes * 60_000);
	if (remainingCooldownMs !== undefined) return { wake: false, reason: "cooldown", ...base, remainingCooldownMs };

	const deliveryId = fleetReplenishDeliveryId(now, config.cooldownMinutes);
	const message = fleetLowWake({
		active,
		minActive: config.minActive,
		...(config.targetActive !== undefined ? { targetActive: config.targetActive } : {}),
		gate,
		perServer,
	});
	return {
		wake: true,
		reason: "below-floor",
		...base,
		...(config.targetActive !== undefined ? { targetActive: config.targetActive } : {}),
		deliveryId,
		message,
	};
}
