import { afterEach } from "bun:test";
import { type FreshRig, freshRig } from "./fresh-relay-rig.ts";

/** The helpers the lane's test files share: a rig that is closed after each test, with the Steward busy (held news waits, so the immediate wake carries it). */
export function useFreshRig() {
	let rig: FreshRig | undefined;
	afterEach(() => {
		rig?.close();
		rig = undefined;
	});
	const BACKOFF_PAST = 16 * 60_000;
	return {
		/** More than the longest pause between two tries. */
		past: BACKOFF_PAST,
		make: (o: Parameters<typeof freshRig>[0] = {}) => {
			rig = freshRig(o);
			rig.world.busy = true;
			return rig;
		},
		/** Replaces the current rig (a second world in one test). */
		setRig: (r: FreshRig | undefined) => {
			rig = r;
		},
		/** Passes the way the daemon polls, with the clock moving past every backoff. */
		drain: async (r: FreshRig, n = 12) => {
			for (let i = 0; i < n; i++) {
				await r.pass();
				r.advance(BACKOFF_PAST);
			}
		},
		alarmCount: (r: FreshRig, key: string) => r.alerts.filter((k) => k === key).length,
		sentTo: (r: FreshRig, thread: string) => r.truth.messages.filter((m) => m.thread === thread),
	};
}
