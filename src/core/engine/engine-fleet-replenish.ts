/**
 * Daemon tick handler for the opt-in overnight / AFK-gated low-watermark fleet replenishment wake.
 * Evaluates live builder counts across configured servers when away or inside the configured overnight window,
 * fails closed on any included server read/connection/sync error, and queues one deduplicated holdable Steward wake
 * while persisting the last-wake timestamp in the same outbox transaction.
 */

import type { ThreadState } from "../adapter/adapter.ts";
import { type FleetReplenishConfig, parseFleetReplenish } from "../config/fleet-replenish-config.ts";
import { cfg } from "../config/layout.ts";
import {
	activeGate,
	evaluateFleetReplenish,
	type FleetReplenishDecision,
	type FleetServerSample,
	remainingFleetCooldownMs,
} from "../decide/fleet-replenish.ts";
import type { Outbox } from "../delivery/deliver.ts";
import type { Log } from "../log.ts";
import { readAfk } from "../ops/afk-held.ts";
import type { Store } from "../store/store.ts";
import type { EngineDeps } from "./engine-support.ts";

export const FLEET_REPLENISH_STATE = "fleet-replenish";
export const FLEET_REPLENISH_KIND = "fleet_replenish";

export type FleetReplenishState = {
	lastWakeAt: number;
	deliveryId?: string;
};

export type FleetReplenishDeps = {
	store: Store;
	log: Log;
	outbox: Outbox;
	conf: string;
	readServers: () => readonly FleetServerSample[];
	skip: () => ReadonlySet<string>;
	/** Override config reading (used by tests; defaults to `fleetReplenish` in `config.json`). */
	config?: () => FleetReplenishConfig;
	now?: () => number;
	defaultTimezone?: string;
};

const isFleetLowId = (id: string) => id.startsWith("fleet-low:");

/**
 * True when a fleet-replenish wake is already held, pending (solo or inside a digest), or claimed by an unresolved fresh command or reserved by a
 * webhook attempt of a wake that is still pending. A claim or reservation outlives its wake when nobody confirmed it, so an ended wake's is not in flight.
 */
function hasInFlightWake(store: Store): boolean {
	if (store.wakes.held(null).some((h) => h.kind === FLEET_REPLENISH_KIND)) return true;
	if (
		store.wakes
			.rows("pending", null)
			.some((r) => r.kind === FLEET_REPLENISH_KIND || r.members.some((m) => m.kind === FLEET_REPLENISH_KIND))
	)
		return true;
	const pending = (wake: string) => store.wakes.status(wake) === "pending";
	if (
		store.fresh
			.unresolved()
			.some((c) => pending(c.deliveryId) && (isFleetLowId(c.deliveryId) || c.newsIds.some(isFleetLowId)))
	)
		return true;
	return store.fresh.webhookClaims().some((c) => isFleetLowId(c.item) && pending(c.wake));
}

function readLastWakeAt(store: Store): number | undefined {
	const raw = store.state.get<Partial<FleetReplenishState>>(FLEET_REPLENISH_STATE);
	return typeof raw?.lastWakeAt === "number" && Number.isFinite(raw.lastWakeAt) ? raw.lastWakeAt : undefined;
}

function episodeKey(decision: Extract<FleetReplenishDecision, { wake: false }>): string | undefined {
	if (decision.reason === "server-error")
		return `server-error:${(decision.failedServers ?? [])
			.map((s) => s.server)
			.sort()
			.join(",")}`;
	if (decision.reason === "no-servers") return "no-servers";
	return undefined;
}

function recordSkipEpisode(
	log: Log,
	prev: string | undefined,
	decision: Extract<FleetReplenishDecision, { wake: false }>,
): string | undefined {
	const key = episodeKey(decision);
	if (!key || key === prev) return key;
	log("fleet-replenish", {
		action: "skip",
		reason: decision.reason,
		...(decision.gate ? { gate: decision.gate } : {}),
		minActive: decision.minActive,
		failedServers: decision.failedServers?.length ?? 0,
	});
	return key;
}

function commitWake(
	deps: Pick<FleetReplenishDeps, "store" | "log" | "outbox">,
	decision: Extract<FleetReplenishDecision, { wake: true }>,
	o: { cooldownMs: number; at: number; prevEpisode: string | undefined },
): string | undefined {
	const { store, log, outbox } = deps;
	let nextEpisode: string | undefined;
	outbox.commit(() => {
		if (hasInFlightWake(store)) return undefined;
		if (remainingFleetCooldownMs(o.at, readLastWakeAt(store), o.cooldownMs) !== undefined) return undefined;
		if (store.wakes.known(decision.deliveryId)) {
			nextEpisode = `already-queued:${decision.deliveryId}`;
			if (nextEpisode !== o.prevEpisode)
				log("fleet-replenish", {
					action: "skip",
					reason: "already-queued",
					gate: decision.gate,
					active: decision.active,
					minActive: decision.minActive,
					failedServers: 0,
				});
			return undefined;
		}
		store.state.set(FLEET_REPLENISH_STATE, {
			lastWakeAt: o.at,
			deliveryId: decision.deliveryId,
		} satisfies FleetReplenishState);
		log("fleet-replenish", {
			action: "wake",
			reason: "below-floor",
			gate: decision.gate,
			active: decision.active,
			minActive: decision.minActive,
			failedServers: 0,
		});
		return {
			message: decision.message,
			deliveryId: decision.deliveryId,
			meta: { kind: FLEET_REPLENISH_KIND },
		};
	});
	return nextEpisode;
}

function checkStillValid(
	deps: Pick<FleetReplenishDeps, "store" | "log" | "readServers" | "skip" | "defaultTimezone">,
	readConfig: () => FleetReplenishConfig,
	at: number,
): boolean {
	try {
		const decision = evaluateFleetReplenish({
			config: readConfig(),
			now: at,
			away: Boolean(readAfk(deps.store)),
			servers: deps.readServers(),
			skipThreads: deps.skip(),
			...(deps.defaultTimezone ? { defaultTimezone: deps.defaultTimezone } : {}),
		});
		if (decision.wake) return true;
		deps.log("fleet-replenish", {
			action: "skip",
			reason: "stale-dropped",
			...(decision.gate ? { gate: decision.gate } : {}),
			...(decision.active !== undefined ? { active: decision.active } : {}),
			minActive: decision.minActive,
			failedServers: decision.failedServers?.length ?? 0,
		});
		return false;
	} catch {
		return false;
	}
}

export function createFleetReplenish(deps: FleetReplenishDeps) {
	const { store, log, outbox, conf, readServers, skip, defaultTimezone } = deps;
	const now = deps.now ?? Date.now;
	const readConfig = deps.config ?? (() => parseFleetReplenish(cfg(conf, "fleetReplenish")));
	let running = false;
	let lastEpisode: string | undefined;

	const stillValid = (at = now()): boolean => checkStillValid(deps, readConfig, at);

	async function tick(): Promise<void> {
		if (running) return;
		const config = readConfig();
		if (!config.enabled) {
			lastEpisode = undefined;
			return;
		}
		const at = now();
		const away = Boolean(readAfk(store));
		if (!activeGate(config, at, away, defaultTimezone)) {
			lastEpisode = undefined;
			return;
		}
		running = true;
		try {
			const decision = evaluateFleetReplenish({
				config,
				now: at,
				away,
				servers: readServers(),
				skipThreads: skip(),
				lastWakeAt: readLastWakeAt(store),
				inFlight: hasInFlightWake(store),
				...(defaultTimezone ? { defaultTimezone } : {}),
			});
			if (!decision.wake) {
				lastEpisode = recordSkipEpisode(log, lastEpisode, decision);
				return;
			}
			lastEpisode = commitWake({ store, log, outbox }, decision, {
				cooldownMs: config.cooldownMinutes * 60_000,
				at,
				prevEpisode: lastEpisode,
			});
		} finally {
			running = false;
		}
	}

	return { tick, stillValid };
}

type EngineFleetHost = {
	store: Store;
	log: Log;
	outbox: Outbox;
	conf: string;
	watchers: readonly {
		srv: { name: string };
		connected: boolean;
		synced: boolean;
		states: ReadonlyMap<string, ThreadState>;
	}[];
};

/** Builds the engine's fleet-replenish ticker wired to its live server watchers and Steward skip set. */
export function fleetReplenishFor(host: EngineFleetHost, d: EngineDeps, skip: () => Set<string>) {
	const fixedConfig = d.fleetReplenish;
	return createFleetReplenish({
		store: host.store,
		log: host.log,
		outbox: host.outbox,
		conf: host.conf,
		...(fixedConfig ? { config: () => fixedConfig } : {}),
		...(d.fleetReplenishTimezone ? { defaultTimezone: d.fleetReplenishTimezone } : {}),
		readServers: () =>
			host.watchers.map((w) => ({
				server: w.srv.name,
				ok: w.connected && w.synced,
				...(!w.connected ? { error: "disconnected" } : !w.synced ? { error: "unsynced" } : {}),
				threads: [...w.states.values()],
			})),
		skip: () => {
			const ids = skip();
			const currentSteward = host.store.steward.current()?.thread;
			if (currentSteward) ids.add(currentSteward);
			return ids;
		},
		...(d.relay?.now ? { now: d.relay.now } : {}),
	});
}
