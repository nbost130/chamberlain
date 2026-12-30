/** The events kept in files of their own beside the main registry (src/core/obs/registry-events.ts), so it stays under its size cap. */
import { T } from "./fields.ts";
import { FRESH_EVENTS } from "./registry-events-fresh.ts";
import { RULINGS_EVENTS } from "./registry-events-rulings.ts";

import { bool, ERR, e, f, failure, int, ms, SRV } from "./registry-spec.ts";

export const SPLIT_EVENTS = {
	...FRESH_EVENTS,
	...RULINGS_EVENTS,
	"token-renewed": e("info", { server: SRV, reason: f(T.enm("age", "401")) }),
	"token-renew-failed": e("warn", { server: SRV, reason: f(T.enm("age", "401")) }),
	/** A queued wake whose source says wait (relay-gate.ts): it is read again after a backoff. Once per row, not per read. */
	"deliver-freshness-wait": e("info", { retry_ms: ms("retryMs") }),
	/** Wakes of a retired Steward given up as too old to replay to the next one (steward-transfer-set.ts). */
	"steward-transfer-expired": e("info", { expired: int() }),
	/** Opt-in overnight / AFK-gated low-watermark fleet replenishment evaluation. */
	"fleet-replenish": e("info", {
		action: f(T.enm("wake", "skip")),
		reason: f(T.enm("below-floor", "server-error", "no-servers", "already-queued", "stale-dropped")),
		gate: f(T.enm("away", "overnight", "away+overnight")),
		active: int(),
		minActive: int(),
		failedServers: int(),
	}),
	"fleet-replenish-error": failure(),
	"pr-batch": e("info", { reported: int(), err: ERR }),
	"pr-batch-error": failure(),
	/** One pass of the held-ledger reconciler that closed or failed something: holds, PR loops, and questions whose pull request is done. */
	"held-reconciled": e("info", {
		closed: int(),
		loopsClosed: int(),
		questionsClosed: int(),
		errors: int(),
		ran: bool(),
	}),
};
