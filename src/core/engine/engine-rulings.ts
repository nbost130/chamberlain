/**
 * The daemon's two rulings passes (#178), run with housekeeping:
 *   - until-closed: rulings whose issue or PR is now closed or merged retire as `until-closed` (src/core/ops/rulings-closed.ts); a lookup that
 *     fails keeps the ruling in force and raises an alarm.
 *   - the auto-offer: words the principal said, heard by the page or relayed by the Steward, are asked about with the idle-thread classifier's
 *     provider (src/core/ops/ruling-offer.ts). Off by default; off, it makes no model call.
 * Each pass guards against running over itself; a failure is logged and never stops the rest of housekeeping.
 */
import type { ClassifyDeps } from "../classifier/classify.ts";
import { cfg } from "../config/layout.ts";
import { parseRulingsConfig } from "../config/rulings-config.ts";
import type { GhRead } from "../decide/hold-lookup.ts";
import type { Log } from "../log.ts";
import { offerRulingsPass } from "../ops/ruling-offer.ts";
import { retireClosedRulings } from "../ops/rulings-closed.ts";
import type { Store } from "../store/store.ts";
import { idleParentsConfig } from "../sweep/sweep.ts";

export type RulingsPassDeps = {
	store: Store;
	conf: string;
	log: Log;
	now: () => number;
	gh?: GhRead;
	alarm: (key: string, title: string, summary: string) => void;
	clearAlarm: (key: string) => void;
	provider?: ClassifyDeps["provider"];
};

/** Both passes, one at a time; `busy` keeps a slow GitHub read or model call from overlapping the next housekeeping run. */
export function createRulingsPasses(d: RulingsPassDeps) {
	let busy = false;
	const untilClosed = async () => {
		try {
			const r = await retireClosedRulings({ ...d, now: d.now() });
			if (r.ran)
				d.log("rulings-until-closed", { retired: r.retired.length, live: r.live.length, failed: r.failed.length });
		} catch (e) {
			d.log("rulings-until-closed-error", { error: String(e).slice(0, 200) });
		}
	};
	const offer = async () => {
		try {
			const mode = parseRulingsConfig(cfg(d.conf, "rulings")).autoOffer.mode;
			if (mode === "off") return;
			await offerRulingsPass({
				store: d.store,
				conf: d.conf,
				log: d.log,
				now: d.now(),
				mode,
				classifier: idleParentsConfig(d.conf).classifier,
				...(d.provider ? { provider: d.provider } : {}),
			});
		} catch (e) {
			d.log("ruling-offer-error", { error: String(e).slice(0, 200) });
		}
	};
	return {
		async tick() {
			if (busy) return;
			busy = true;
			try {
				await untilClosed();
				await offer();
			} finally {
				busy = false;
			}
		},
	};
}
