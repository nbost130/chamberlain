/**
 * A failed read is unknown, never "nothing there": an undelivered finding stays open, and wakes no one again, while its thread's
 * read throws or its server is disconnected. Only a good read that no longer shows the run resolves it.
 */
import { describe, expect, test } from "bun:test";
import { memStore } from "../../testing/store.ts";
import { runSource } from "../items/source.ts";
import type { Store } from "../store/store.ts";
import {
	type RunSnap,
	selectUndelivered,
	type TurnSnap,
	type UndeliveredSource,
	undeliveredPrior,
	undeliveredSource,
} from "./undelivered.ts";

const RUN: RunSnap = {
	id: "run:13",
	ordinal: 13,
	status: "completed",
	startedAt: "2026-11-15T12:34:25.394Z",
	completedAt: "2026-11-15T12:34:28.957Z",
	executedModel: null,
};
const STUCK: TurnSnap[] = [{ type: "assistant_message" }, { type: "user_message" }];
const ANSWERED: TurnSnap[] = [...STUCK, { type: "assistant_message" }];

type Read = "stuck" | "answered" | "throws";
const THREAD = {
	id: "t1",
	title: "Pilot B",
	parentThreadId: null,
	settled: false,
	snoozed: false,
	archived: false,
	status: "idle",
};

/** One server with one thread, read as `read` says; `connected` false is a dropped connection. */
const source = (read: Read, connected = true): UndeliveredSource => ({
	server: "alpha",
	connected,
	threads: [THREAD],
	latestRun: async () => {
		if (read === "throws") throw Error("socket closed");
		return { run: RUN, items: read === "stuck" ? STUCK : ANSWERED };
	},
});

const T0 = Date.parse("2026-11-15T12:35:00Z");
let minute = 0;
/** One scan a minute later than the last (well inside the 15-minute repeat). */
const scan = (store: Store, read: Read, connected = true) =>
	runSource(
		store,
		undeliveredSource({
			cfg: { maxDurationSeconds: 10 },
			select: () => selectUndelivered([source(read, connected)], 10_000),
			prior: () => undeliveredPrior(store),
		}),
		{ now: T0 + ++minute * 60_000 },
	);
const statusOf = (store: Store) => store.items.list({ source: "check:undelivered-message" }).map((i) => i.status);

describe("undelivered: an unreadable thread keeps its finding", () => {
	test("found, read throws, read ok, disconnect, reconnect: one wake, never resolved", async () => {
		const store = memStore();
		expect((await scan(store, "stuck")).notified).toHaveLength(1);
		expect((await scan(store, "throws")).notified).toEqual([]);
		expect(statusOf(store)).toEqual(["triggered"]);
		expect((await scan(store, "stuck")).notified).toEqual([]);
		expect((await scan(store, "stuck", false)).notified).toEqual([]);
		expect(statusOf(store)).toEqual(["triggered"]);
		expect((await scan(store, "stuck")).notified).toEqual([]);
		expect(statusOf(store)).toEqual(["triggered"]);
	});

	test("a good read that is no longer undelivered resolves it", async () => {
		const store = memStore();
		await scan(store, "stuck");
		await scan(store, "answered");
		expect(statusOf(store)).toEqual(["resolved"]);
	});

	test("a thread never seen undelivered and now unreadable creates nothing", async () => {
		const store = memStore();
		expect((await scan(store, "throws")).notified).toEqual([]);
		expect((await scan(store, "stuck", false)).notified).toEqual([]);
		expect(statusOf(store)).toEqual([]);
	});

	test("the selection names what it could not read", async () => {
		expect(await selectUndelivered([source("throws")], 10_000)).toEqual({
			hits: [],
			unreadable: [{ server: "alpha", threadId: "t1" }],
		});
		expect((await selectUndelivered([source("stuck", false)], 10_000)).unreadable).toEqual([
			{ server: "alpha", threadId: "t1" },
		]);
	});
});
