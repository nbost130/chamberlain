/**
 * The records an earlier build (#152, #154) kept of which transport a wake used: the database key `t3:wake-transport` (one record holding every
 * wake's, no trailing colon: #152) and `t3:wake-transport:<delivery id>` (one per wake: #154). This build reads none of them to deliver, but a wake
 * whose record says an RPC dispatch had begun may ALREADY have landed over RPC, and a webhook send of it would be a second delivery. So, once, when
 * the relay starts and holds the lock, in every startup mode (freshContext off included): each such wake that is still pending is dead-lettered with
 * one alarm naming it, and the records are deleted, all in one transaction. The operator decides (cancel it if it landed, retry it if not).
 * This is the one place the off path differs from main, and only when such a record exists: production had none on 2026-12-02.
 */
import type { Store } from "../store/store.ts";
import { type Ctx, raise } from "./relay-ctx.ts";
import { freshAlarms } from "./relay-fresh-alarms.ts";

/** The key an earlier build kept ALL its records under (no trailing colon), and the prefix of its per-wake keys. */
export const LEGACY_KEY = "t3:wake-transport";

type Record_ = { via?: unknown; dispatchedAt?: unknown };

/** Pure: whether a stored record says an RPC dispatch of the wake had begun (so it may have landed). Anything unreadable is not "begun": it is reported by the caller. */
const dispatched = (rec: unknown): boolean =>
	typeof rec === "object" &&
	rec !== null &&
	(rec as Record_).via === "rpc" &&
	(rec as Record_).dispatchedAt !== undefined;

/** The legacy keys, found exactly: the singleton, and the per-wake keys under its colon prefix. */
export function legacyKeys(store: Store): string[] {
	return store.state.keys(LEGACY_KEY).filter((k) => k === LEGACY_KEY || k.startsWith(`${LEGACY_KEY}:`));
}

/** The delivery ids a legacy key names as dispatched over RPC: the singleton holds a map of every wake's record, a per-wake key one. */
function idsOf(store: Store, key: string): string[] {
	const value = store.state.get<unknown>(key);
	if (key !== LEGACY_KEY) return dispatched(value) ? [key.slice(LEGACY_KEY.length + 1)] : [];
	if (typeof value !== "object" || value === null) return [];
	return Object.entries(value)
		.filter(([, rec]) => dispatched(rec))
		.map(([id]) => id);
}

/** Fences the wakes the legacy records name and deletes the records. Returns the delivery ids it dead-lettered. */
export function fenceLegacy(r: Ctx): string[] {
	const { store } = r;
	const keys = legacyKeys(store);
	if (!keys.length) return [];
	return store.tx(() => {
		const fenced: string[] = [];
		for (const id of new Set(keys.flatMap((k) => idsOf(store, k)))) {
			const row = store.wakes.find(id);
			if (row?.status === "pending" && store.wakes.finish(row.id, "dead_letter", r.clock())) fenced.push(id);
		}
		for (const key of keys) store.state.delete(key);
		if (fenced.length) {
			r.d.log("wake-legacy-fenced", { deliveryIds: fenced });
			raise(r, "wake-legacy-fenced", freshAlarms.legacy(fenced));
		}
		return fenced;
	});
}
