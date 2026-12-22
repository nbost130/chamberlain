import { afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadInput } from "../core/adapter/adapter.ts";
import type { FleetReplenishConfig } from "../core/config/fleet-replenish-config.ts";
import type { Engine } from "../core/engine/engine.ts";
import type { EngineDeps } from "../core/engine/engine-support.ts";
import type { Store } from "../core/store/store.ts";
import { noAlert } from "./alert.ts";
import { createFakeAdapter, type FakeAdapter } from "./fake-adapter.ts";
import { testRelayLock } from "./lock.ts";
import { memStore } from "./store.ts";

type FleetLogged = { event: string; [k: string]: unknown };

export const fleetThread = (id: string, status: string, over: Partial<ThreadInput> = {}): ThreadInput => ({
	id,
	title: `Builder ${id}`,
	status,
	...over,
});

export const UTC_DAY = Date.parse("2026-12-20T14:00:00Z");
export const UTC_NIGHT = Date.parse("2026-12-20T23:00:00Z");

export function useFleetReplenishFixtures(makeEngine: (d: EngineDeps) => Engine) {
	const dirs: string[] = [];
	const engines: { stop: () => Promise<void> }[] = [];
	const stores: Store[] = [];

	afterEach(async () => {
		for (const e of engines.splice(0)) await e.stop();
		for (const s of stores.splice(0)) s.close();
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	function trackDir(dir: string) {
		dirs.push(dir);
		return dir;
	}

	function trackStore(store: Store) {
		stores.push(store);
		return store;
	}

	function harness(o: {
		now: number;
		store?: Store;
		fleetReplenish?: FleetReplenishConfig;
		configDoc?: Record<string, unknown>;
		servers?: { name: string; adapter: FakeAdapter; sshHost?: string }[];
		preparePrNm?: EngineDeps["preparePrNm"];
		debounceMs?: number;
	}) {
		const root = trackDir(mkdtempSync(join(tmpdir(), "chamberlain-fleet-")));
		const conf = join(root, "conf");
		mkdirSync(conf, { recursive: true, mode: 0o700 });
		writeFileSync(join(conf, "decision-rights.md"), "Steward rights.", { mode: 0o600 });
		writeFileSync(join(conf, "steward-thread"), "steward-1", { mode: 0o600 });
		if (o.configDoc) writeFileSync(join(conf, "config.json"), JSON.stringify(o.configDoc), { mode: 0o600 });

		const store = o.store ?? memStore();
		const primary = o.servers?.[0]?.adapter ?? createFakeAdapter();
		const servers = o.servers ?? [{ name: "main", adapter: primary }];
		const clock = { t: o.now };
		const events: FleetLogged[] = [];

		const engine = makeEngine({
			conf,
			lock: testRelayLock(store),
			store,
			alert: noAlert,
			housekeeping: true,
			...(o.fleetReplenish ? { fleetReplenish: o.fleetReplenish } : {}),
			fleetReplenishTimezone: "UTC",
			servers: servers.map(({ adapter, ...server }) => ({ server: { ...server, adapter: "fake" }, adapter })),
			...(o.preparePrNm ? { preparePrNm: o.preparePrNm } : {}),
			timing: { debounceMs: 5, lagMs: 5, quietMs: 5, tickMs: 3_600_000 },
			relay: { retryAfterMs: () => 10, debounceMs: o.debounceMs ?? 0, rightsInline: true, now: () => clock.t },
			log: (event, data = {}) => events.push({ event, ...data }),
		});
		engines.push(engine);
		void engine.start();
		return { engine, store, primary, servers, clock, events, conf };
	}

	return { harness, trackDir, trackStore };
}
