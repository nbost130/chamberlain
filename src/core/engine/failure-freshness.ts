import type { Inspector } from "../adapter/adapter-inspect.ts";

type Freshness = "send" | "wait" | "cancel";

/** A fresh successful run supersedes old failure notifications, irrespective of provider. Throws when the thread cannot be read. */
export async function readFreshness(inspect: Inspector | undefined, threadId: string): Promise<Freshness> {
	if (!inspect?.look) return "send";
	const current = await inspect.look(threadId);
	if (!current) return "send";
	if (current.active || current.waiting) return "wait";
	if (["completed", "idle"].includes(current.latestStatus ?? "")) return "cancel";
	return current.latestStatus === "failed" ? "send" : "wait";
}

/** The relay's gate for a queued failure wake: a read that throws holds the row ("wait") for the next attempt. */
export async function failureFreshness(inspect: Inspector | undefined, threadId: string): Promise<Freshness> {
	try {
		return await readFreshness(inspect, threadId);
	} catch {
		return "wait";
	}
}
