/**
 * The T3 adapter's registry parts for the entry points (src/core/adapter/adapter-entry.ts): its own commands, the pinned view's re-post,
 * read-token renewal, settled threads, the overhead investigator and the receipts Steward recovery reads.
 */
import type { AdapterTooling } from "../../core/adapter/adapter-entry.ts";
import { investigatorFor } from "./investigator.ts";
import { t3ThreadModels } from "./model-tools.ts";
import { postConfigured, viewRepostMessage } from "./post.ts";
import { prefetchReceipts, RECEIPT_WORKER_ARG, runReceiptWorker } from "./receipts-async.ts";
import { renewReadToken } from "./renew-token.ts";
import { t3Server } from "./server.ts";
import { t3StateDbPath } from "./settings.ts";
import { t3SettledThreads } from "./settled-threads.ts";

export const t3Tooling: AdapterTooling = {
	threadModels: t3ThreadModels,
	commands: {
		peek: () => import("./peek.ts"),
		t3x: () => import("./t3x.ts"),
		compat: () => import("./compat.ts"),
		"queue-waits": () => import("./queue-waits.ts"),
		"switch-steward": () => import("./switch-steward.ts"),
		steward: () => import("./steward-cli.ts"),
		"synthetic-wake": () => import("./synthetic-wake.ts"),
	},
	repostView: (conf, { queueUrl, capability }) => postConfigured(conf, viewRepostMessage(queueUrl, capability)),
	renewReadToken: (conf, server) => renewReadToken(conf, t3Server(server)),
	settledThreads: t3SettledThreads,
	investigator: investigatorFor,
	receipts: {
		workerArg: RECEIPT_WORKER_ARG,
		runWorker: runReceiptWorker,
		prefetch: (candidates) => prefetchReceipts(t3StateDbPath(), candidates),
	},
};
