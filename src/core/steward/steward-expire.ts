/**
 * `chamberlain steward expire`: the operator gives up a retired generation's old wakes that were never seen to be handled, without touching
 * the database by hand. It only marks them expired; the daemon, the one relay, gives up their held and unsent replays and closes the
 * transfer on its next pass. Without --live it lists what it would expire and changes nothing.
 */
import type { Store } from "../store/store.ts";
import { expireTransferSet, firstLandedAt, transferSet } from "./steward-transfer-set.ts";

export const expireUsage = "chamberlain steward expire --gen <retired gen> --older-than <hours> [--live]";
const HOUR_MS = 3600_000;
const LISTED = 20;

type ExpireArgs = { gen: number; hours: number; live: boolean };

/** Strict: every argument is a known flag with a value of its kind, or nothing runs. */
function parseArgs(argv: readonly string[]): ExpireArgs | undefined {
	const values = new Map<string, number>();
	let live = false;
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i] as string;
		if (flag === "--live") {
			live = true;
			continue;
		}
		const raw = argv[++i];
		if ((flag !== "--gen" && flag !== "--older-than") || raw === undefined || !/^\d+(\.\d+)?$/.test(raw))
			return undefined;
		values.set(flag, Number(raw));
	}
	const gen = values.get("--gen");
	const hours = values.get("--older-than");
	if (gen === undefined || hours === undefined || !Number.isInteger(gen)) return undefined;
	return { gen, hours, live };
}

/** Returns the exit code: 0 done (or nothing to do), 2 usage or a generation that is not retired. */
export function runExpire(
	store: Store,
	argv: readonly string[],
	out: (line: string) => void,
	now = Date.now(),
): number {
	const a = parseArgs(argv);
	if (!a) {
		out(`usage: ${expireUsage}`);
		return 2;
	}
	if (!store.steward.transfer(a.gen)) {
		out(`steward expire: generation ${a.gen} has no transfer: only a retired generation's wakes can be expired`);
		return 2;
	}
	const before = now - a.hours * HOUR_MS;
	const rows = a.live ? expireTransferSet(store, a.gen, before, now) : transferSet(store, a.gen, before);
	out(
		`${a.live ? "expired" : "would expire"} ${rows.length} unreceipted wakes of generation ${a.gen} that landed more than ${a.hours}h ago`,
	);
	for (const r of rows.slice(0, LISTED))
		out(`  ${r.deliveryId} age=${Math.round((now - firstLandedAt(store, r)) / HOUR_MS)}h`);
	if (rows.length > LISTED) out(`  and ${rows.length - LISTED} more`);
	if (!a.live) out("nothing changed: add --live to expire them for good");
	else if (rows.length)
		out(
			"the daemon gives up their unsent replays on its next pass, and closes the transfer once nothing newer is left",
		);
	return 0;
}
