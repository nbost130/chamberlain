/**
 * The optional parts of an adapter's registry entry (`AdapterEntry`, adapter.ts): what the command-line tools and the daemon's startup need
 * from a backend before, or without, making an adapter for a server. The entry points reach every one of these through the registry,
 * never by importing a backend. The degrade rule for each missing part is in the header of adapter.ts.
 */
import type { ServerEntry } from "../config/servers.ts";
import type { ThreadModel } from "../llm/selection.ts";
import type { Investigator } from "../overhead/investigator.ts";
import type { EvidenceCandidate, EvidenceFinder } from "../steward/steward-evidence.ts";
import type { ThreadModelTools } from "./adapter-models.ts";

/** A command-line tool, loaded only when it runs. */
export type AdapterCommand = () => Promise<{ main: (argv: string[]) => unknown }>;

/** Where the decision-queue page answers, and the view key a re-posted view carries. */
type ViewAddress = { queueUrl: string; capability: string };

/** Finds, in the backend's own record, the receipts of wakes that were delivered. The search runs in a worker process of the daemon. */
type ReceiptTools = {
	/** The daemon argument that starts the worker. */
	workerArg: string;
	runWorker(): Promise<void>;
	prefetch(candidates: EvidenceCandidate[]): Promise<EvidenceFinder>;
};

export type AdapterTooling = {
	/** The commands that are about this backend alone, by the name `chamberlain <name>` runs them as. */
	commands?: Readonly<Record<string, AdapterCommand>>;
	/** The commands that set this backend up: they run before config.json lists a server of it. */
	setupCommands?: Readonly<Record<string, AdapterCommand>>;
	/** Posts the pinned Decisions view again, with no new question. */
	repostView?(conf: string, view: ViewAddress): Promise<{ ok: boolean; detail: string }>;
	/** Replaces the read token a server entry names. */
	renewReadToken?(conf: string, server: ServerEntry): Promise<void>;
	/** Which of `want` are settled threads on this server. Best effort: an offline server gives none. */
	settledThreads?(conf: string, server: ServerEntry, want: ReadonlySet<string>): Promise<ReadonlySet<string>>;
	/** Starts the overhead investigator's thread. */
	investigator?(conf: string, where: { model: ThreadModel; projectId: string }): Investigator;
	receipts?: ReceiptTools;
	/** The models of a thread: catalog, readiness, import and launch selection. */
	threadModels?: ThreadModelTools;
};
