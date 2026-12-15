/**
 * The heartbeat: once a minute, write the daemon's state for the page and turn a server that stays disconnected into an alarm. An auth
 * refusal (`state: "auth-refused"`) alarms even when the server may be offline. Split out of createEngine (src/core/engine/engine.ts).
 */

import { type AlarmText, alarms } from "../messages.ts";
import { readAfk } from "../ops/afk-held.ts";
import type { Store } from "../store/store.ts";

export type HeartbeatServer = {
	name: string;
	connected: boolean;
	downMs: number;
	/** `up` on a live socket, `auth-refused` after ticket 401/403, otherwise `offline`. Omitted by a watcher that has not said. */
	state?: "up" | "offline" | "auth-refused";
	/** Set with `auth-refused`, for example `ticket 401`, so `afk status` can name the refusal. */
	lastError?: string;
};

export type HeartbeatDeps = {
	store: Store;
	/** Each watcher's connection state. */
	watchers: readonly { health(): HeartbeatServer }[];
	/** How many wake deliveries have failed in a row, from the relay. */
	failures: () => number;
	/** Whether the named server is one that is often asleep (no alarm when it stays down). An auth refusal alarms anyway. */
	mayBeOffline: (server: string) => boolean | undefined;
	raiseAlarm: (key: string, a: AlarmText) => void;
	/** What this process has logged since it started: `warn` and `error` rows, and the logger's counters (`rejected` and `redacted` must read zero). */
	logCounts?: () => Record<string, number>;
};

export function createHeartbeat({ store, watchers, failures, mayBeOffline, raiseAlarm, logCounts }: HeartbeatDeps) {
	/** Once a minute: write the heartbeat file and turn silent stops into alarms. */
	function heartbeat() {
		const states = watchers.map((w) => w.health());
		store.state.set("heartbeat", {
			t: new Date().toISOString(),
			away: Boolean(readAfk(store)),
			deliveryFailures: failures(),
			servers: states,
			...(logCounts ? { log: logCounts() } : {}),
		});
		for (const s of states) alarmFor(s);
	}

	function alarmFor(s: HeartbeatServer) {
		if (s.state === "auth-refused") {
			raiseAlarm(`auth-refused:${s.name}`, alarms.authRefused(s.name, s.lastError ?? "ticket refused"));
			return;
		}
		if (!s.connected && s.downMs > 10 * 60_000 && !mayBeOffline(s.name))
			raiseAlarm(`disconnected:${s.name}`, alarms.serverDown(s.name, Math.round(s.downMs / 60000)));
	}

	return { beat: heartbeat };
}
