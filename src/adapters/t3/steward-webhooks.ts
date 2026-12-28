/**
 * After a Steward switch, retire the previous generation's T3 wake and compact webhooks (#216).
 * One-shot reminders and the new generation's pair stay. A T3 or token failure is reported; the switch itself already committed.
 */
import { CONF } from "../../core/config/config.ts";
import { cfg } from "../../core/config/layout.ts";
import { parseModels } from "../../core/llm/selection.ts";
import { modelConnection } from "./model.ts";
import { openWithin } from "./ping.ts";
import { connect, type Rpc } from "./rpc.ts";
import { firstValue } from "./rpc-first.ts";

export const STEWARD_WAKE_TITLE = "Chamberlain: Steward wake";
export const STEWARD_COMPACT_TITLE = "Chamberlain: Steward compact";

export type StewardWebhookTask = { id: string; title: string; threadId: string | null };
type StewardWebhookRetireResult = {
	removed: StewardWebhookTask[];
	failed: { id: string; reason: string }[];
};

const STEWARD_WEBHOOK_TITLES = new Set([STEWARD_WAKE_TITLE, STEWARD_COMPACT_TITLE]);

/** Wake/compact webhooks whose bound thread is not the generation that just went live. */
function staleStewardWebhooks(tasks: StewardWebhookTask[], liveThreadId: string): StewardWebhookTask[] {
	return tasks.filter((t) => STEWARD_WEBHOOK_TITLES.has(t.title) && t.threadId !== liveThreadId);
}

/** List, then delete every stale Steward wake/compact webhook. Continues after a per-task failure. */
export async function retireStaleStewardWebhooks(
	liveThreadId: string,
	io: { list: () => Promise<StewardWebhookTask[]>; remove: (id: string) => Promise<void> },
): Promise<StewardWebhookRetireResult> {
	const stale = staleStewardWebhooks(await io.list(), liveThreadId);
	const removed: StewardWebhookTask[] = [];
	const failed: { id: string; reason: string }[] = [];
	for (const task of stale) {
		try {
			await io.remove(task.id);
			removed.push(task);
		} catch (e) {
			failed.push({ id: task.id, reason: e instanceof Error ? e.message : String(e) });
		}
	}
	return { removed, failed };
}

function asTask(raw: unknown): StewardWebhookTask | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const t = raw as { id?: unknown; title?: unknown; threadId?: unknown; schedule?: { type?: unknown } };
	if (typeof t.id !== "string" || typeof t.title !== "string") return undefined;
	if (t.threadId !== null && typeof t.threadId !== "string") return undefined;
	if (t.schedule?.type !== "webhook") return undefined;
	return { id: t.id, title: t.title, threadId: t.threadId };
}

async function listTasks(rpc: Rpc): Promise<StewardWebhookTask[]> {
	const value = await firstValue(rpc, "scheduledTasks.subscribe", {});
	const tasks = (value as { tasks?: unknown })?.tasks;
	if (!Array.isArray(tasks)) throw Error("scheduled-task snapshot unavailable");
	return tasks.map(asTask).filter((t): t is StewardWebhookTask => t !== undefined);
}

async function deleteTask(rpc: Rpc, id: string): Promise<void> {
	await rpc.request("scheduledTasks.delete", { id }, { ms: 15_000, what: "delete scheduled task" });
}

/**
 * Retire prior-generation Steward webhooks on the configured Steward T3 server.
 * Never throws: a missing operate token or an unreachable server is printed, and the committed switch stays.
 */
export async function retirePriorStewardWebhooks(
	liveThreadId: string,
	out: (line: string) => void,
	err: (line: string) => void,
	conf = CONF,
): Promise<void> {
	try {
		const server = parseModels(cfg(conf, "models")).steward?.server;
		if (!server) throw Error("models.steward names no server");
		const { origin, token } = modelConnection(conf, server);
		const rpc = await openWithin(connect, origin, token, 15_000);
		try {
			const { removed, failed } = await retireStaleStewardWebhooks(liveThreadId, {
				list: () => listTasks(rpc),
				remove: (id) => deleteTask(rpc, id),
			});
			out(`retired ${removed.length} stale steward webhook${removed.length === 1 ? "" : "s"}`);
			for (const task of removed) out(`  ${task.id} ${task.title}`);
			for (const fail of failed) err(`  ${fail.id} ${fail.reason}`);
		} finally {
			rpc.ws.close();
		}
	} catch (e) {
		err(`steward switch: could not retire prior wake/compact webhooks: ${e instanceof Error ? e.message : String(e)}`);
	}
}
