/**
 * Built-in pr-batch monitor: r+ queued, rollup-ready batches, check failures, merge conflicts.
 * Own timer (`sweep.prBatch.intervalMinutes`, default 20).
 */
import { CONF } from "../config/config.ts";
import { cfg } from "../config/layout.ts";
import type { Outbox } from "../delivery/deliver.ts";
import { evaluateSource, recordEvaluation } from "../items/source.ts";
import type { Log } from "../log.ts";
import { type PrBatchConfig, parsePrBatch } from "../pr-batch/config.ts";
import { type GraphqlRead, ghGraphql } from "../pr-batch/query.ts";
import { prBatchSource } from "../pr-batch/source.ts";
import { preparePrWakes } from "../prepare-pr/wake.ts";
import type { Store } from "../store/store.ts";

const CLOCK = "pr-batch-clock";
type Clock = { lastAt: number };

function prBatchConfig(conf = CONF): PrBatchConfig {
	try {
		const raw = cfg(conf, "sweep");
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return parsePrBatch(undefined);
		return parsePrBatch((raw as { prBatch?: unknown }).prBatch);
	} catch {
		return parsePrBatch(undefined);
	}
}

export type PrBatchDeps = {
	store: Store;
	log: Log;
	outbox: Outbox;
	conf: string;
	now?: () => number;
	graphql?: GraphqlRead;
};

export function createPrBatch({ store, log, outbox, conf, now = Date.now, graphql = ghGraphql }: PrBatchDeps) {
	let running = false;
	let warned = false;
	async function tick(): Promise<void> {
		if (running) return;
		const batch = prBatchConfig(conf);
		if (!batch.enabled) return;
		if (!batch.repos.length) {
			if (!warned) console.error("chamberlain: sweep.prBatch is enabled with no repos. Set sweep.prBatch.repos.");
			warned = true;
			return;
		}
		const at = now();
		const prior = store.state.get<Partial<Clock>>(CLOCK);
		if (typeof prior?.lastAt === "number" && at - prior.lastAt < batch.intervalMinutes * 60_000) return;
		running = true;
		try {
			const evaluation = await evaluateSource(prBatchSource(batch, graphql));
			outbox.commit(() => {
				const outcome = recordEvaluation(store, evaluation, { now: at });
				store.state.set(CLOCK, { lastAt: at } satisfies Clock);
				log("pr-batch", {
					reported: outcome.notified.length,
					...(outcome.ok ? {} : { error: outcome.error }),
				});
				if (!outcome.notified.length) return undefined;
				return preparePrWakes(
					outcome.notified,
					at,
					"pr-batch",
					(n, part) => `[chamberlain] pr-batch: ${part}${n} pull-request finding${n === 1 ? "" : "s"}.`,
				).map((w) => ({ ...w, meta: { kind: "sweep" } }));
			});
		} finally {
			running = false;
		}
	}
	return { tick };
}
