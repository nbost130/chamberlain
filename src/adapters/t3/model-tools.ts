/** The T3 adapter's thread-model tools (src/core/adapter/adapter-models.ts). */
import type { PinnedThread, ThreadModelTools, ThreadSelections } from "../../core/adapter/adapter-models.ts";
import { projectCatalog } from "../../core/llm/model-report.ts";
import { parseModels, type ThreadModel } from "../../core/llm/selection.ts";
import { within } from "../../core/within.ts";
import { launchSelection } from "./launch-selection.ts";
import { modelConnection, validateThreadModel } from "./model.ts";
import { readModelCatalog } from "./model-catalog.ts";
import { preflightFailure } from "./model-preflight.ts";
import { catalogOf } from "./model-probe.ts";
import { inspectHost, inspectThread } from "./model-readiness.ts";
import { openWithin } from "./ping.ts";
import { connect } from "./rpc.ts";

type Projection = {
	thread?: {
		modelSelection?: { instanceId: string; model: string; options?: { id: string; value: string | boolean }[] };
	};
};

async function readSelections(conf: string, server: string, threads: readonly PinnedThread[]) {
	const { origin, token } = modelConnection(conf, server);
	const rpc = await openWithin(connect, origin, token, 15_000);
	const found: ThreadSelections = {};
	try {
		const catalog = await readModelCatalog(rpc);
		for (const { role, threadId } of threads) {
			const p = (await within(
				rpc.request("orchestration.getThreadProjection", { threadId }),
				15_000,
				"projection",
			)) as Projection;
			const s = p.thread?.modelSelection;
			if (!s) throw Error(`threads.${role}: existing model selection unavailable`);
			const model = parseModels({
				[role]: {
					adapter: "t3",
					server,
					instanceId: s.instanceId,
					model: s.model,
					options: Object.fromEntries((s.options ?? []).map((o) => [o.id, o.value])),
				},
			})[role] as ThreadModel;
			validateThreadModel(model, catalog);
			found[role] = { threadId, model };
		}
	} finally {
		rpc.ws.close();
	}
	return found;
}

export const t3ThreadModels: ThreadModelTools = {
	catalog: async (inspection, server) => projectCatalog(server, await catalogOf(inspection, server)),
	inspectRole: inspectThread,
	inspectHost,
	readSelections,
	launchSelection,
	failure: preflightFailure,
};
