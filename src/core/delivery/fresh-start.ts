/**
 * The startup guard of the fresh lane (#151, fix round 2). There is no mode flip while the daemon runs and no half-way mode: `freshContext` is read ONCE,
 * into one frozen value, and that same value builds the adapter, the relay and the wake. What can still go wrong is a daemon restarted in a different mode
 * from the one it died in, with a wake in flight under the old one. So the daemon REFUSES to start when the mode it was asked for does not match what is in
 * flight, and says how to settle it by hand. A refused start writes nothing.
 *
 *   turning ON  (the last start was off): refused while a Steward wake that went by the webhook, or that an earlier build sent over RPC, is not settled.
 *               Such a wake may already have landed, and the lane would send it, or its news, a second time over another transport.
 *   turning OFF (or starting off at all): refused while a fresh command has no answer from T3 and its wake is pending or dead-lettered. It may have
 *               landed, and the webhook would send that wake again. A wake that ended (cancelled by the operator, or delivered), or whose row retention
 *               has since pruned (only an ended row is pruned), is never sent again by any transport, so its command does not count (issue 167).
 *
 * Restarting in the SAME mode is never refused: whatever is in flight then belongs to that mode's own path (the lane resends an unanswered command, main's
 * transport settles its own records), and a crash must never leave the daemon unable to start.
 */
import { selfCommand } from "../config/config.ts";
import type { FreshPolicy } from "../steward/fresh-context.ts";
import type { Store } from "../store/store.ts";
import type { WakeCommand } from "../store/store-fresh.ts";
import type { OutboxRow } from "../store/store-wakes.ts";

/** The state key that says the last start that got past this guard was on. Absent: it was off. */
const FRESH_MODE_KEY = "fresh-mode";

export type FreshStartRefusal = { title: string; summary: string };

/**
 * Whether the lane may give this wake a command, or is the one holding it: it has never been tried; or its last command has no result (it is resent, not
 * replaced); or its last command was proven rejected and NOTHING ELSE has tried the wake since (its `lastAttemptAt` is still the one the rejection recorded).
 * Any other attempt (the webhook's, after the lane handed the wake over: `leave`, or while the daemon ran off) means the wake may already have landed another
 * way, and it is never given another command.
 */
export function mayMint(store: Store, row: OutboxRow): boolean {
	if (store.fresh.left(row.deliveryId)) return false;
	const last = store.fresh.commands(row.deliveryId).at(-1);
	if (!last) return row.attempts === 0 && row.lastAttemptAt === undefined;
	return !last.result || (last.result.outcome === "rejected" && row.lastAttemptAt === last.result.lastAttemptAt);
}

/** The Steward's wakes that are not settled (pending or dead-lettered), have an attempt behind them, and are not the lane's own. */
function unsettled(store: Store): OutboxRow[] {
	return [...store.wakes.rows("pending", null), ...store.wakes.rows("dead_letter", null)].filter(
		(r) => (r.attempts > 0 || r.lastAttemptAt !== undefined) && !mayMint(store, r),
	);
}

/**
 * The fresh commands T3 has not answered whose wake the webhook could still send: pending, or dead-lettered (a retry makes it pending). A cancelled wake
 * is a tombstone and a delivered one is finished: neither is sent again, and a missing row was one of the two. Their commands stay unresolved for good
 * (only the lane records an answer, and it resends only a pending wake), so counting them would refuse off forever (issue 167).
 */
function unanswered(store: Store): WakeCommand[] {
	return store.fresh.unresolved().filter((c) => {
		const status = store.wakes.find(c.deliveryId)?.status;
		return status === "pending" || status === "dead_letter";
	});
}

const named = (xs: string[]) => `${xs.slice(0, 8).join(", ")}${xs.length > 8 ? `, and ${xs.length - 8} more` : ""}`;
const wakes = () => selfCommand("wakes");

function refuseOn(rows: OutboxRow[]): FreshStartRefusal {
	const many = rows.length !== 1;
	return {
		title: "chamberlain will not start with freshContext on: wakes are in flight on the webhook",
		summary: `${rows.length} Steward wake${many ? "s have" : " has"} been tried by the webhook, or by an earlier build over RPC, and ${many ? "are" : "is"} not settled: ${named(rows.map((r) => r.deliveryId))}. ${many ? "They" : "It"} may already have reached the Steward, and turning the fresh lane on now could send ${many ? "them" : "it"}, or the news ${many ? "they" : "it"} carried, a second time over RPC. Nothing was changed. Check: \`${wakes()} fresh-check on\`. Settle by hand: leave freshContext off until \`${wakes()} list\` shows no pending wake and no dead letter (the daemon, off, delivers or dead-letters them); give one up with \`${wakes()} cancel <id>\`; re-send a dead letter with \`${wakes()} retry <id>\` (by the webhook, while off). Then turn it on and start again.`,
	};
}

function refuseOff(deliveryIds: string[]): FreshStartRefusal {
	const many = deliveryIds.length !== 1;
	return {
		title: "chamberlain will not start with freshContext off: fresh commands have no answer from T3",
		summary: `${deliveryIds.length} fresh wake command${many ? "s have" : " has"} no answer from T3: ${named(deliveryIds)}. ${many ? "They" : "It"} may already have landed, and starting off would send ${many ? "those wakes" : "that wake"} again by the webhook. Nothing was changed. Check: \`${wakes()} fresh-check off\`. Drain by hand: start with freshContext on and leave it on until the check says none is unanswered (the daemon sends each command again, unchanged, until T3 answers). Or give a wake up with \`${wakes()} cancel <id>\`: its command then no longer counts here, it is never sent again, and the news it carried goes by the webhook once the daemon runs off, a repeat if the command did land.`,
	};
}

/** Pure read: why the daemon must not start in this mode, or undefined. Writes nothing, so a refused start changes nothing. */
export function checkFreshStart(store: Store, policy: FreshPolicy): FreshStartRefusal | undefined {
	if (policy === "off") {
		const open = unanswered(store);
		return open.length ? refuseOff(open.map((c) => c.deliveryId)) : undefined;
	}
	if (store.state.get(FRESH_MODE_KEY) === "on") return undefined;
	const rows = unsettled(store);
	return rows.length ? refuseOn(rows) : undefined;
}

/** After the guard passed: remembers whether this start is on, so that the next start knows whether it is turning something on. Writes only on a change. */
export function recordFreshStart(store: Store, policy: FreshPolicy): void {
	const was = store.state.get(FRESH_MODE_KEY) === "on";
	if (policy !== "off" && !was) store.state.set(FRESH_MODE_KEY, "on");
	else if (policy === "off" && was) store.state.delete(FRESH_MODE_KEY);
}
