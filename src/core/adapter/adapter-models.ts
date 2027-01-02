/** The thread-model part of a registry entry (`AdapterTooling.threadModels`): what the `models` commands ask of a backend. */

import type { ThreadKey } from "../config/layout-schema.ts";
import type { PrepareFailure } from "../delivery/preflight.ts";
import type { BuilderCandidate } from "../llm/builder-routing.ts";
import type { HostVerdict, Inspection, RoleReport, SafeCatalog } from "../llm/model-report.ts";
import type { LaunchRole, ThreadModel } from "../llm/selection.ts";

export type PinnedThread = { role: ThreadKey; threadId: string };
export type ThreadSelections = Partial<Record<ThreadKey, { threadId: string; model: ThreadModel }>>;

export type ThreadModelTools = {
	/** The server's providers, models and options, whitelisted for printing. */
	catalog(inspection: Inspection, server: string): Promise<SafeCatalog>;
	/** Read-only readiness of one role's pinned selection. Never dispatches or mutates. */
	inspectRole(inspection: Inspection, role: string, model: ThreadModel): Promise<RoleReport>;
	/** Read-only readiness of one builder-profile host: the first candidate that can run, else why none can. */
	inspectHost(inspection: Inspection, server: string, candidates: readonly BuilderCandidate[]): Promise<HostVerdict>;
	/** The selections the pinned threads have now, for `models import`. */
	readSelections(conf: string, server: string, threads: readonly PinnedThread[]): Promise<ThreadSelections>;
	/** The launch arguments for a role's configured selection. */
	launchSelection(
		conf: string,
		role: LaunchRole,
	): Promise<{ server: string; launch: Readonly<Record<string, unknown>> }>;
	/** The fixed diagnostic for a failure: never the backend's own text. */
	failure(error: unknown): PrepareFailure;
};
