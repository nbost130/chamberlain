/** The events kept in files of their own beside the main registry (src/core/obs/registry-events.ts), so it stays under its size cap. */
import { FRESH_EVENTS } from "./registry-events-fresh.ts";
import { RULINGS_EVENTS } from "./registry-events-rulings.ts";

import { e, ms } from "./registry-spec.ts";

export const SPLIT_EVENTS = {
	...FRESH_EVENTS,
	...RULINGS_EVENTS,
	/** A queued wake whose source says wait (relay-gate.ts): it is read again after a backoff. Once per row, not per read. */
	"deliver-freshness-wait": e("info", { retry_ms: ms("retryMs") }),
};
