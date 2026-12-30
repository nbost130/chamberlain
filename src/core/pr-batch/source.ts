/** Built-in item source `check:pr-batch`. */
import type { Finding, ItemSource } from "../items/source.ts";
import { PR_BATCH, type PrBatchConfig } from "./config.ts";
import { prBatchFindings } from "./findings.ts";
import { type GraphqlRead, listOpenPrs } from "./query.ts";

export function prBatchSource(cfg: PrBatchConfig, graphql: GraphqlRead): ItemSource {
	return {
		name: `check:${PR_BATCH}`,
		mode: cfg.mode,
		run: async () => {
			const findings: Finding[] = [];
			for (const target of cfg.repos) {
				const prs = await listOpenPrs(target.repo, graphql);
				findings.push(...prBatchFindings(target, prs, cfg.rollupTitle));
			}
			return findings;
		},
	};
}
