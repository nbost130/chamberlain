/** Built-in item source `check:pr-batch`. */
import type { Finding, ItemSource } from "../items/source.ts";
import type { Store } from "../store/store.ts";
import { PR_BATCH, type PrBatchConfig } from "./config.ts";
import { prBatchFindings } from "./findings.ts";
import { type GraphqlRead, listOpenPrs } from "./query.ts";

const SOURCE = `check:${PR_BATCH}`;

export function prBatchSource(cfg: PrBatchConfig, graphql: GraphqlRead, store: Store): ItemSource {
	return {
		name: SOURCE,
		mode: cfg.mode,
		onError: (error) => `pr-batch could not read GitHub: ${error}`,
		run: async () => {
			const findings: Finding[] = [];
			for (const repo of cfg.repos) {
				const prs = await listOpenPrs(repo, graphql);
				findings.push(
					...prBatchFindings(repo, prs, cfg.batchSize, (key) => {
						const item = store.items.get(SOURCE, key);
						return item !== undefined && item.status !== "resolved";
					}),
				);
			}
			return findings;
		},
	};
}
