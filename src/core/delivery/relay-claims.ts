/**
 * The alarms of the items a wake reserved (`wake_item_claims`) and of the commands T3 has not answered: nothing reserved may vanish silently. It runs
 * whatever `freshContext` is, since a wake cancelled in one mode can be named only after a restart in the other, and the webhook reserves items in both.
 */
import type { AlarmText } from "../messages.ts";
import type { WakeCommand } from "../store/store-fresh.ts";
import { type Ctx, raise } from "./relay-ctx.ts";
import { freshAlarms } from "./relay-fresh-alarms.ts";

/** How long a command may wait unresolved, measured from its immutable `created_at`, before its alarm. */
export const STUCK_MS = 15 * 60_000;

/** Raises an alarm once per episode: not while its item is open. Inside the caller's transaction, so the row commits with the state change that asked for it. */
export function raiseOnce(r: Ctx, key: string, a: AlarmText): void {
	const open = r.store.items.get("alarm", key);
	if (open && open.status !== "resolved") return;
	raise(r, key, a);
}
export const resolveAlarm = (r: Ctx, key: string): void => void r.store.items.resolve("alarm", key, r.clock());
export const unresolvedKey = (c: WakeCommand) => `wake-unresolved:${c.deliveryId}:${c.seq}`;

/** The alarms of one unresolved command, by what became of its wake. A poison or rejected wake raised its own when it was dead-lettered. */
function scanCommand(r: Ctx, c: WakeCommand): void {
	const w = r.store.wakes.find(c.deliveryId);
	if (w?.status === "pending") {
		if (r.clock() - c.createdAt < STUCK_MS) return;
		r.store.tx(() => raiseOnce(r, unresolvedKey(c), freshAlarms.unresolved(c.deliveryId, c.seq, STUCK_MS / 60_000)));
	} else if (w?.status !== "dead_letter") {
		r.store.tx(() => {
			resolveAlarm(r, unresolvedKey(c));
			if (!c.newsIds.length) return;
			const key = `wake-news-cancelled:${c.deliveryId}:${c.seq}`;
			raiseOnce(r, key, freshAlarms.newsCancelled(c.deliveryId, c.seq, c.newsIds));
		});
	}
}

type Reserved = ReturnType<Ctx["store"]["fresh"]["webhookClaims"]>;

/**
 * One alarm per webhook attempt whose wake has ended while the items it carried are still reserved. A pending wake's may yet be bound, and so may those of
 * an accepted wake whose delivered commit is owed (it may have been cancelled meanwhile): the next pass looks again.
 */
function scanReserved(r: Ctx, claims: Reserved): void {
	const owed = new Set([...r.owed.values()].map((row) => row.deliveryId));
	const attempts = Map.groupBy(claims, (c) => `wake-news-unconfirmed:${c.wake}:${c.at}`);
	for (const [key, items] of attempts) {
		const wake = items[0]?.wake as string;
		const status = r.store.wakes.status(wake);
		if (status === "pending" || owed.has(wake)) continue;
		const news = items.map((c) => c.item);
		r.store.tx(() => raiseOnce(r, key, freshAlarms.newsUnconfirmed(wake, status ?? "gone", news)));
	}
}

/**
 * Once a pass, whatever the transport's readiness or any backoff. With `freshContext` off it stops looking once nothing is reserved or unanswered,
 * until the relay reserves something again.
 */
export function scanClaims(r: Ctx): void {
	if (!r.fresh && !r.claimsOpen) return;
	const commands = r.store.fresh.unresolved();
	const reserved = r.store.fresh.webhookClaims();
	for (const c of commands) scanCommand(r, c);
	scanReserved(r, reserved);
	r.claimsOpen = commands.length + reserved.length > 0;
}
