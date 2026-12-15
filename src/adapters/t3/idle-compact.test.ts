/**
 * T3 runs a `/compact` turn on a thread that has sat idle (#159). Its items are the newest in the thread, but nobody said them: a thread
 * whose last real message asks for a gate answer must still be listed with that message, idle from its own time, under a key the
 * compaction does not change.
 */
import { describe, expect, test } from "bun:test";
import { idleKey, idleParentFindings } from "../../core/decide/idle-parents.ts";
import { type IdleThreadSource, selectIdleThreads } from "../../core/decide/idle-select.ts";
import { link } from "../../testing/adapters-t3-watch-fixtures.ts";
import { NOW, thread } from "../../testing/core-idle-parents-fixtures.ts";
import { withoutIdleCompact } from "./idle-compact.ts";

type Item = Record<string, unknown>;
const MIN = 60_000;
const CFG = { maxThreads: 10, repeatHours: 2 };
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * MIN).toISOString();
const GATE = "Opened the PR. Waiting on your go before I merge: say go, or tell me what to change.";

const human = (itemId: string, text: string, minutesAgo: number) => ({
	type: "user_message",
	itemId,
	runId: `run-${itemId}`,
	text,
	createdBy: "user",
	creationSource: "web",
	updatedAt: at(minutesAgo),
});
const reply = (itemId: string, text: string, minutesAgo: number, runId = `run-${itemId}`) => ({
	type: "assistant_message",
	itemId,
	runId,
	status: "completed",
	text,
	updatedAt: at(minutesAgo),
});

/** The thread before T3 compacts it: a task, then a report that asks for a gate answer. */
const REAL: Item[] = [human("u1", "Ship the fix", 260), reply("a1", GATE, 200)];

/** The items T3's idle compaction adds, in each shape a projection may give them. */
const SHAPES: Record<string, { turnItems: Item[]; runs?: unknown[] }> = {
	"an idle-compact: id on the message and its reply": {
		turnItems: [
			{
				type: "user_message",
				itemId: "idle-compact:u9",
				runId: "run-c",
				text: "/compact",
				createdBy: "agent",
				creationSource: "server",
				updatedAt: at(140),
			},
			reply("idle-compact:a9", "", 139, "run-c"),
		],
	},
	"a system /compact message and a reply in its run that has text": {
		turnItems: [
			{
				type: "user_message",
				itemId: "u9",
				runId: "run-c",
				text: "/compact",
				createdBy: "agent",
				creationSource: "server",
				updatedAt: at(140),
			},
			reply("a9", "Context compacted.", 139, "run-c"),
		],
	},
	"a reply whose run the projection's runs name as started by an idle-compact: message": {
		turnItems: [reply("a9", "Compaction complete", 139, "run-c")],
		runs: [{ id: "run-c", userMessageId: "idle-compact:u9" }],
	},
	"a bare /compact message and an empty reply, with no run ids": {
		turnItems: [
			{ type: "user_message", itemId: "u9", text: "/compact", createdBy: "agent", updatedAt: at(140) },
			{ type: "assistant_message", itemId: "a9", status: "completed", text: "", updatedAt: at(139) },
		],
	},
};

/** A source of one thread whose reads go through the real T3 adapter's `lastAssistant`. */
function sourceOf(turnItems: unknown[], runs: unknown[] = []): IdleThreadSource {
	const l = link(async () => ({ turnItems, runs }));
	return {
		server: "main",
		connected: true,
		threads: [thread({ id: "t1", title: "Builder" })],
		liveChildren: () => 0,
		lastAssistant: (id) => l.inspector.lastAssistant!(id),
	};
}
const select = (turnItems: unknown[], runs: unknown[] = []) =>
	selectIdleThreads([sourceOf(turnItems, runs)], NOW, { thresholdMinutes: 5 });

describe("an idle /compact turn after a real gate question (#159)", () => {
	for (const [shape, compact] of Object.entries(SHAPES)) {
		describe(shape, () => {
			const items = [...REAL, ...compact.turnItems];
			test("the thread is listed with the real message, idle from that message", async () => {
				const { threads, unreadable } = await select(items, compact.runs);
				expect(unreadable).toEqual([]);
				expect(threads).toHaveLength(1);
				expect(threads[0]).toMatchObject({ threadId: "t1", lastMessage: GATE, idleMinutes: 200, looksLikeAsk: true });
			});
			test("the re-list key is the one the thread had before the compaction", async () => {
				const before = (await select(REAL)).threads[0]!;
				const after = (await select(items, compact.runs)).threads[0]!;
				expect(after.lastMessageHash).toBe(before.lastMessageHash);
				expect(idleKey(after)).toBe(idleKey(before));
			});
			test("a finding already reported before the compaction is the same finding after it, not a new one", async () => {
				const [first] = idleParentFindings(await select(REAL), CFG);
				const again = idleParentFindings(await select(items, compact.runs), CFG, {
					prior: [{ dedupKey: first!.dedupKey, text: first!.text }],
				});
				expect(again.map((f) => f.dedupKey)).toEqual([first!.dedupKey]);
				expect(again[0]!.text).toContain(GATE.slice(0, 40));
				expect(again[0]!.text).toContain("idle 200 min");
			});
			test("the adapter reads the last message past the compaction, and previous is the human's task", async () => {
				const l = link(async () => ({ turnItems: items, runs: compact.runs ?? [] }));
				expect(await l.inspector.lastAssistant!("t1")).toEqual({
					id: "a1",
					text: GATE,
					at: at(200),
					previous: { by: "human", text: "Ship the fix" },
				});
				expect(await l.inspector.lastMessage("t1")).toBe(GATE);
			});
		});
	}

	test("a real message after the compaction is the last message, with its own time and key", async () => {
		const items = [...REAL, ...SHAPES["an idle-compact: id on the message and its reply"]!.turnItems];
		const before = (await select(items)).threads[0]!;
		const later = [...items, human("u2", "go", 100), reply("a2", "Merged. Nothing further.", 90)];
		const after = (await select(later)).threads[0]!;
		expect(after).toMatchObject({ lastMessage: "Merged. Nothing further.", idleMinutes: 90, looksLikeAsk: false });
		expect(after.lastMessageHash).not.toBe(before.lastMessageHash);
	});

	test("a thread with nothing but idle-compact items is not listed, and is not unreadable", async () => {
		const only = SHAPES["a system /compact message and a reply in its run that has text"]!.turnItems;
		expect(await select(only)).toEqual({ threads: [], unreadable: [] });
	});

	test("a compaction that runs again after a still-unanswered question keeps the same message and idle time", async () => {
		const twice = [
			...REAL,
			...SHAPES["an idle-compact: id on the message and its reply"]!.turnItems,
			{
				type: "user_message",
				itemId: "idle-compact:u10",
				runId: "run-d",
				text: "/compact",
				createdBy: "agent",
				updatedAt: at(30),
			},
			reply("idle-compact:a10", "", 29, "run-d"),
		];
		expect((await select(twice)).threads[0]).toMatchObject({ lastMessage: GATE, idleMinutes: 200 });
	});
});

describe("withoutIdleCompact", () => {
	const compact = SHAPES["a system /compact message and a reply in its run that has text"]!.turnItems;
	test("a projection with no idle compaction comes back as it was", () => {
		expect(withoutIdleCompact(REAL)).toEqual(REAL);
		expect(withoutIdleCompact([])).toEqual([]);
	});
	test("it removes the compaction's items and keeps every other item, in order", () => {
		const items = [...REAL, ...compact, human("u2", "thanks", 100)];
		expect(withoutIdleCompact(items).map((i) => i.itemId)).toEqual(["u1", "a1", "u2"]);
	});
	test("the principal's own /compact is theirs and stays", () => {
		const own = { ...human("u3", "/compact", 50), creationSource: "web" };
		expect(withoutIdleCompact([...REAL, own]).map((i) => i.itemId)).toEqual(["u1", "a1", "u3"]);
	});
	test("an empty assistant message that follows no compaction stays; so does text that only mentions /compact", () => {
		const empty = { type: "assistant_message", itemId: "a5", status: "completed", text: "", updatedAt: at(10) };
		const about = reply("a6", "I ran /compact on the old branch.", 9);
		expect(withoutIdleCompact([...REAL, empty, about]).map((i) => i.itemId)).toEqual(["u1", "a1", "a5", "a6"]);
	});
	test("a real message from anyone after a bare compaction ends its reach", () => {
		const bare = [
			{ type: "user_message", itemId: "u9", text: "/compact", createdBy: "agent", updatedAt: at(140) },
			{ type: "assistant_message", itemId: "a9", status: "completed", text: "", updatedAt: at(139) },
			{ type: "user_message", itemId: "u10", text: "carry on", createdBy: "user", updatedAt: at(100) },
			{ type: "assistant_message", itemId: "a10", status: "completed", text: "", updatedAt: at(99) },
		];
		expect(withoutIdleCompact(bare).map((i) => i.itemId)).toEqual(["u10", "a10"]);
	});
});
