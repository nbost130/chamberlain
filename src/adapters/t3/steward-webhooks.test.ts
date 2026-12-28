/** #216: a live Steward switch retires the previous generation's wake and compact webhooks. */
import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { modelServer } from "../../testing/model-server.ts";
import {
	retirePriorStewardWebhooks,
	retireStaleStewardWebhooks,
	STEWARD_COMPACT_TITLE,
	STEWARD_WAKE_TITLE,
	type StewardWebhookTask,
} from "./steward-webhooks.ts";

const task = (id: string, title: string, threadId: string | null): StewardWebhookTask => ({ id, title, threadId });

const servers: ReturnType<typeof modelServer>[] = [];
afterEach(() => {
	for (const s of servers.splice(0)) s.close();
});
function setup() {
	const s = modelServer();
	servers.push(s);
	return s;
}

function scheduled(
	id: string,
	title: string,
	threadId: string | null,
	type: string = "webhook",
): { id: string; title: string; threadId: string | null; schedule: { type: string } } {
	return { id, title, threadId, schedule: { type } };
}

async function retire(s: ReturnType<typeof modelServer>, live = "thread-g2") {
	const out: string[] = [];
	const err: string[] = [];
	await retirePriorStewardWebhooks(
		live,
		(line) => out.push(line),
		(line) => err.push(line),
		s.conf,
	);
	return { out, err };
}

test("an old wake/compact pair is removed; the new pair and an old-thread one-shot reminder stay", async () => {
	const tasks: StewardWebhookTask[] = [
		task("old-wake", STEWARD_WAKE_TITLE, "thread-g1"),
		task("old-compact", STEWARD_COMPACT_TITLE, "thread-g1"),
		task("new-wake", STEWARD_WAKE_TITLE, "thread-g2"),
		task("new-compact", STEWARD_COMPACT_TITLE, "thread-g2"),
		task("reminder", "Standup reminder", "thread-g1"),
	];
	const deleted: string[] = [];
	const result = await retireStaleStewardWebhooks("thread-g2", {
		list: async () => tasks,
		remove: async (id) => {
			deleted.push(id);
		},
	});
	expect(deleted).toEqual(["old-wake", "old-compact"]);
	expect(result.removed.map((t) => t.id)).toEqual(["old-wake", "old-compact"]);
	expect(result.failed).toEqual([]);
	expect(tasks.filter((t) => !deleted.includes(t.id)).map((t) => t.id)).toEqual([
		"new-wake",
		"new-compact",
		"reminder",
	]);
});

test("a delete failure is recorded and the remaining stale tasks are still retired", async () => {
	const tasks: StewardWebhookTask[] = [
		task("old-wake", STEWARD_WAKE_TITLE, "thread-g1"),
		task("old-compact", STEWARD_COMPACT_TITLE, "thread-g1"),
		task("old-extra", STEWARD_WAKE_TITLE, "thread-g0"),
	];
	const deleted: string[] = [];
	const result = await retireStaleStewardWebhooks("thread-g2", {
		list: async () => tasks,
		remove: async (id) => {
			if (id === "old-compact") throw Error("delete refused");
			deleted.push(id);
		},
	});
	expect(deleted).toEqual(["old-wake", "old-extra"]);
	expect(result.removed.map((t) => t.id)).toEqual(["old-wake", "old-extra"]);
	expect(result.failed).toEqual([{ id: "old-compact", reason: "delete refused" }]);
});

test("retirePriorStewardWebhooks deletes stale webhook tasks on the model server", async () => {
	const s = setup();
	s.tasks.push(
		scheduled("old-wake", STEWARD_WAKE_TITLE, "thread-g1"),
		scheduled("old-compact", STEWARD_COMPACT_TITLE, "thread-g1"),
		scheduled("new-wake", STEWARD_WAKE_TITLE, "thread-g2"),
		scheduled("reminder", "Standup reminder", "thread-g1", "once"),
	);
	const { out, err } = await retire(s);
	expect(err).toEqual([]);
	expect(out[0]).toBe("retired 2 stale steward webhooks");
	expect(s.tasks.map((t) => t.id).sort()).toEqual(["new-wake", "reminder"]);
});

test("a matching title whose schedule is not a webhook is left alone", async () => {
	const s = setup();
	s.tasks.push(
		scheduled("cron-wake", STEWARD_WAKE_TITLE, "thread-g1", "cron"),
		scheduled("old-wake", STEWARD_WAKE_TITLE, "thread-g1"),
	);
	const { err } = await retire(s);
	expect(err).toEqual([]);
	expect(s.tasks.map((t) => t.id)).toEqual(["cron-wake"]);
});

test("a missing operate token is reported and no task is deleted", async () => {
	const s = setup();
	s.tasks.push(scheduled("old-wake", STEWARD_WAKE_TITLE, "thread-g1"));
	rmSync(`${s.conf}/secrets/test-token`);
	const { out, err } = await retire(s);
	expect(out).toEqual([]);
	expect(err.join("\n")).toContain("could not retire prior wake/compact webhooks");
	expect(s.tasks.map((t) => t.id)).toEqual(["old-wake"]);
	expect(s.requests.some((r) => r.tag === "scheduledTasks.delete")).toBe(false);
});

test("an unreachable server is reported and the committed switch stays", async () => {
	const s = setup();
	s.tasks.push(scheduled("old-wake", STEWARD_WAKE_TITLE, "thread-g1"));
	s.config.servers[0].origin = "http://127.0.0.1:1";
	s.config.web.decisionsServer.origin = "http://127.0.0.1:1";
	s.save();
	const { out, err } = await retire(s);
	expect(out).toEqual([]);
	expect(err.join("\n")).toContain("could not retire prior wake/compact webhooks");
	expect(s.tasks.map((t) => t.id)).toEqual(["old-wake"]);
});

test("a partial delete failure logs the removed tasks and the failed id", async () => {
	const s = setup();
	s.tasks.push(
		scheduled("old-wake", STEWARD_WAKE_TITLE, "thread-g1"),
		scheduled("old-compact", STEWARD_COMPACT_TITLE, "thread-g1"),
	);
	s.state.failDeletes.push("old-compact");
	const { out, err } = await retire(s);
	expect(out.join("\n")).toContain("old-wake");
	expect(err.join("\n")).toContain("old-compact");
	expect(s.tasks.map((t) => t.id)).toEqual(["old-compact"]);
});
