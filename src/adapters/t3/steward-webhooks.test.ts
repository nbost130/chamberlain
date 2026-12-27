/** #216: a live Steward switch retires the previous generation's wake and compact webhooks. */
import { expect, test } from "bun:test";
import {
	retireStaleStewardWebhooks,
	STEWARD_COMPACT_TITLE,
	STEWARD_WAKE_TITLE,
	type StewardWebhookTask,
} from "./steward-webhooks.ts";

const task = (id: string, title: string, threadId: string | null): StewardWebhookTask => ({ id, title, threadId });

test("an old wake/compact pair is removed; the new pair and an old-thread one-shot reminder stay", async () => {
	const tasks: StewardWebhookTask[] = [
		task("old-wake", STEWARD_WAKE_TITLE, "thread-g1"),
		task("old-compact", STEWARD_COMPACT_TITLE, "thread-g1"),
		task("new-wake", STEWARD_WAKE_TITLE, "thread-g2"),
		task("new-compact", STEWARD_COMPACT_TITLE, "thread-g2"),
		task("reminder", "Standup reminder", "thread-g1"),
	];
	const deleted: string[] = [];
	const removed = await retireStaleStewardWebhooks("thread-g2", {
		list: async () => tasks,
		remove: async (id) => {
			deleted.push(id);
		},
	});
	expect(deleted).toEqual(["old-wake", "old-compact"]);
	expect(removed.map((t) => t.id)).toEqual(["old-wake", "old-compact"]);
	expect(tasks.filter((t) => !deleted.includes(t.id)).map((t) => t.id)).toEqual([
		"new-wake",
		"new-compact",
		"reminder",
	]);
});
