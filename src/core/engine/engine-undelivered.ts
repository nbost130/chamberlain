/**
 * Scans every watched server for short completed runs where the model never replied, and wakes the Steward to resend.
 * Own timer (`sweep.undelivered.intervalMinutes`, default 1), run from housekeeping.
 */

import {
	selectUndelivered,
	type UndeliveredSource,
	undeliveredConfig,
	undeliveredPrior,
	undeliveredSource,
} from "../decide/undelivered.ts";
import { undeliveredWakes } from "../decide/undelivered-wake.ts";
import type { Outbox } from "../delivery/deliver.ts";
import { evaluateSource, recordEvaluation } from "../items/source.ts";
import type { Log } from "../log.ts";
import type { Store } from "../store/store.ts";

const CLOCK = "undelivered-clock";
type Clock = { lastAt: number };

export type UndeliveredDeps = {
	store: Store;
	log: Log;
	outbox: Outbox;
	conf: string;
	sources: () => readonly UndeliveredSource[];
	skip: () => ReadonlySet<string>;
	now?: () => number;
};

export function createUndelivered({ store, log, outbox, conf, sources, skip, now = Date.now }: UndeliveredDeps) {
	let running = false;
	async function tick(): Promise<void> {
		if (running) return;
		const cfg = undeliveredConfig(conf);
		if (!cfg.enabled) return;
		const at = now();
		const prior = store.state.get<Partial<Clock>>(CLOCK);
		if (typeof prior?.lastAt === "number" && at - prior.lastAt < cfg.intervalMinutes * 60_000) return;
		running = true;
		try {
			const source = undeliveredSource({
				cfg,
				select: () => selectUndelivered(sources(), cfg.maxDurationSeconds * 1000, skip()),
				prior: () => undeliveredPrior(store),
			});
			const evaluation = await evaluateSource(source);
			outbox.commit(() => {
				const outcome = recordEvaluation(store, evaluation, { now: at });
				store.state.set(CLOCK, { lastAt: at } satisfies Clock);
				log("undelivered-message", {
					reported: outcome.notified.length,
					...(outcome.ok ? {} : { error: outcome.error }),
				});
				if (!outcome.notified.length) return undefined;
				return undeliveredWakes(outcome.notified, at).map((w) => ({ ...w, meta: { kind: "sweep" } }));
			});
		} finally {
			running = false;
		}
	}
	return { tick };
}
