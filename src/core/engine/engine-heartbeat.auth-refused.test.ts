/** Auth refusal alarms at once, including when the server may be offline. An unreachable server still waits, and still stays quiet then. */
import { expect, test } from "bun:test";
import { memStore } from "../../testing/store.ts";
import type { Adapter } from "../adapter/adapter.ts";
import type { Core } from "./engine.ts";
import { createHeartbeat, type HeartbeatServer } from "./engine-heartbeat.ts";
import { nextConnection, WatcherReads } from "./engine-watcher-reads.ts";

function beat(server: HeartbeatServer, mayBeOffline: boolean) {
	const store = memStore();
	const raised: { key: string; summary: string }[] = [];
	createHeartbeat({
		store,
		watchers: [{ health: () => server }],
		failures: () => 0,
		mayBeOffline: () => mayBeOffline,
		raiseAlarm: (key, a) => raised.push({ key, summary: a.summary }),
	}).beat();
	const saved = store.state.get<{ servers: HeartbeatServer[] }>("heartbeat");
	store.close();
	return { raised, saved };
}

const down = (over: Partial<HeartbeatServer> = {}): HeartbeatServer => ({
	name: "laptop",
	connected: false,
	downMs: 11 * 60_000,
	state: "offline",
	...over,
});

test("an auth refusal alarms even when the server may be offline, and the heartbeat names it", () => {
	for (const lastError of ["ticket 401", "ticket 403"]) {
		const quiet = beat(down({ state: "auth-refused", lastError, downMs: 1_000 }), true);
		expect(quiet.raised.map((a) => a.key)).toEqual(["auth-refused:laptop"]);
		expect(quiet.raised[0]!.summary).toContain(lastError);
		expect(quiet.saved?.servers).toEqual([
			expect.objectContaining({ name: "laptop", state: "auth-refused", lastError, connected: false }),
		]);
	}
	const offline = beat(down(), true);
	expect(offline.raised).toEqual([]);
	expect(offline.saved?.servers[0]).toMatchObject({ state: "offline", connected: false });
});

test("an unreachable server alarms only after ten minutes, and only when it may not be offline", () => {
	expect(beat(down({ downMs: 10 * 60_000 }), false).raised).toEqual([]);
	expect(beat(down(), false).raised.map((a) => a.key)).toEqual(["disconnected:laptop"]);
	expect(beat(down({ state: "auth-refused", lastError: "ticket 401" }), false).raised.map((a) => a.key)).toEqual([
		"auth-refused:laptop",
	]);
});

test("a repeat refusal does not restart the outage, and a connection clears it", () => {
	const start = { connected: true, epoch: 1, lastOk: 0, authRefused: false };
	const dropped = nextConnection(start, false, undefined, 1_000);
	expect(dropped).toEqual({ connected: false, epoch: 2, lastOk: 1_000, authRefused: false });
	const ignored = nextConnection(dropped, false, { lastError: "ticket 401" }, 4_000);
	expect(ignored.authRefused).toBe(false);
	const refused = nextConnection(dropped, false, { authRefused: true, lastError: "ticket 401" }, 5_000);
	expect(refused).toEqual({
		connected: false,
		epoch: 2,
		lastOk: 1_000,
		authRefused: true,
		lastError: "ticket 401",
	});
	const cleared = nextConnection(refused, false, undefined, 9_000);
	expect(cleared).toEqual({ connected: false, epoch: 2, lastOk: 1_000, authRefused: false });
	expect(cleared.lastError).toBeUndefined();
	const up = nextConnection(refused, true, undefined, 9_000);
	expect(up).toEqual({ connected: true, epoch: 3, lastOk: 1_000, authRefused: false });
});

test("the watcher's health is what the heartbeat alarms on", () => {
	const watcher = new WatcherReads({} as Core, { name: "laptop", adapter: "fake" }, {
		capabilities: [],
	} as unknown as Adapter);
	watcher.applyConnection(false, { authRefused: true, lastError: "ticket 401" }, 5_000);
	expect(watcher.health()).toMatchObject({
		name: "laptop",
		connected: false,
		state: "auth-refused",
		lastError: "ticket 401",
	});
	const raised: string[] = [];
	const store = memStore();
	createHeartbeat({
		store,
		watchers: [watcher],
		failures: () => 0,
		mayBeOffline: () => true,
		raiseAlarm: (key) => raised.push(key),
	}).beat();
	expect(raised).toEqual(["auth-refused:laptop"]);
	expect(store.state.get<{ servers: { state: string; lastError: string }[] }>("heartbeat")?.servers[0]).toMatchObject({
		state: "auth-refused",
		lastError: "ticket 401",
	});
	watcher.applyConnection(false, undefined, 9_000);
	expect(watcher.health().state).toBe("offline");
	expect(watcher.health().lastError).toBeUndefined();
	store.close();
});
