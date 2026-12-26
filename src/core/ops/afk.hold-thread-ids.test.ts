/** Hold thread ids: every T3 shape, on `--thread` and on the positional card thread, and nothing that is not an id. */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { refsOf } from "../decide/hold-reconcile.ts";
import { askQuestion, type Question } from "../items/questions.ts";
import { openStore } from "../store/sqlite-store.ts";
import { dbPath } from "../store/store.ts";
import { heldFrom, holdFieldsOk, readHoldArgs } from "./afk-args.ts";
import { cleanRef, type Held, heldOpen, REF_SHAPES } from "./afk-held.ts";

const UUID = "1370cbb9-2384-4c21-97b5-7b4e9cc203af";
const UUID_B = "2a2b68e6-13fd-4f3c-8d1e-081b84e0cb2d";
const LAUNCHED = `mcp:launch:${"0a1b2c3d".repeat(8)}`;
const DELEGATED =
	"thread:delegated-task:command%3Amcp%3A0031c8a2-1482-4440-93fc-df49fc0e2dcb%3Adelegate-task%3Aexample-1";
/** One of each shape a hold must accept. The short token is what holds already stored before T3 ids. */
const SHAPES: [string, string][] = [
	["bare uuid", UUID],
	["mcp uuid", `mcp:${UUID}`],
	["mcp launch", LAUNCHED],
	["thread project", `thread:project:${UUID}:${UUID_B}`],
	["thread delegated-task", DELEGATED],
	["thread subagent", "thread:subagent:abc"],
	["thread provider", "thread:provider:claudeAgent:native-thread:provider-thread%3Aexample"],
	["import", "import:claudeAgent:9d3c1a2b-0000-4000-8000-000000000001"],
	["short token", "th-abc1"],
];
/** Not a thread id: whitespace, controls, traversal, injection, the wrong length, or the wrong shape. */
const REFUSED = [
	"a b",
	" th-abc1",
	"th-abc1\n",
	"th-abc1\r",
	"th-abc1\t",
	"th-abc1\0x",
	"../etc/passwd",
	"..",
	"thread:subagent:..",
	"thread:subagent:foo..bar",
	"thread:subagent:%2e%2e",
	"thread:subagent:.%2e",
	"thread:subagent:%2e.",
	"thread:subagent:.%2E%2fetc",
	"thread:subagent:%2E%2E%2fetc",
	"thread:subagent:../../etc",
	`${LAUNCHED}/../x`,
	"$(id)",
	"th-abc1;rm",
	"`id`",
	"th-abc1|sh",
	"' OR 1=1 --",
	"a".repeat(81),
	"a".repeat(513),
	`thread:subagent:${"a".repeat(500)}`,
	"mcp:launch:NOTHEX",
	`mcp:launch:${"AB".repeat(32)}`,
	"mcp:not-a-uuid",
	"thread:Delegated:x",
	"thread:subagent",
	"thread:subagent:a(b)",
	"thread:subagent:has space",
	"thread:subagent:%00",
	"thread:subagent:%0a",
	"thread:subagent:%7f",
];

const hold = (threadId: string, server = "main"): Held => ({ t: "t", thread: "x", what: "y", threadId, server });

describe("a hold's thread id", () => {
	test("accepts each T3 shape and the short token, including ones the old 80-character class dropped", () => {
		expect(LAUNCHED.includes(":")).toBe(true);
		expect(`thread:project:${UUID}:${UUID_B}`.length).toBeGreaterThan(80);
		expect(DELEGATED.length).toBeGreaterThan(80);
		for (const [label, id] of SHAPES) {
			expect([label, REF_SHAPES.threadId.test(id), cleanRef({ threadId: id })]).toEqual([
				label,
				true,
				{ threadId: id },
			]);
			const flagged = readHoldArgs(["Billing", "waits", "--thread", id, "--server", "main", "--item", "Q-abcd1"]);
			expect([label, holdFieldsOk(flagged), flagged.ref]).toEqual([label, true, { threadId: id }]);
			const positional = readHoldArgs(["Billing", "waits", "", id, "--server", "second", "--item", "Q-abcd1"]);
			expect([label, holdFieldsOk(positional), positional.cardThread]).toEqual([label, true, id]);
			expect(heldFrom({ ...positional, thread: "Billing", what: "waits" }, "Q-abcd1", undefined)).toMatchObject({
				threadId: id,
				server: "second",
			});
			expect(refsOf({ ...hold(id), ref: { threadId: id } }).map((r) => [r.value, r.server])).toEqual([[id, "main"]]);
			expect(refsOf(hold(id)).map((r) => r.value)).toEqual([id]);
		}
	});

	test("refuses whitespace, controls, traversal, injection, and a string that is only long", () => {
		for (const id of REFUSED) {
			expect([JSON.stringify(id), REF_SHAPES.threadId.test(id), cleanRef({ threadId: id })]).toEqual([
				JSON.stringify(id),
				false,
				undefined,
			]);
			expect(holdFieldsOk(readHoldArgs(["Billing", "waits", "--thread", id, "--server", "main"]))).toBe(false);
			expect(holdFieldsOk(readHoldArgs(["Billing", "waits", "", id, "--server", "main"]))).toBe(false);
			expect(refsOf(hold(id))).toEqual([]);
		}
	});

	test("a blank positional card thread is not a thread id, so a hold can still name a PR", () => {
		const h = readHoldArgs(["Billing", "waits", "", "", "--pr", "o/r#1", "--item", "Q-abcd1"]);
		expect(holdFieldsOk(h)).toBe(true);
		expect(h.cardThread).toBe("");
		expect(heldFrom({ ...h, thread: "Billing", what: "waits" }, "Q-abcd1", undefined).threadId).toBeUndefined();
	});
});

describe("afk.ts hold accepts those ids and refuses the rest", () => {
	function cli(dir: string, ...args: string[]) {
		const { XDG_STATE_HOME: _s, XDG_CACHE_HOME: _c, XDG_CONFIG_HOME: _f, CHAMBERLAIN_STATE: _a, ...rest } = process.env;
		return spawnSync(process.execPath, [new URL("./afk.ts", import.meta.url).pathname, ...args], {
			env: { ...rest, HOME: dir, CHAMBERLAIN_STATE: `${dir}/state`, CHAMBERLAIN_CONF: `${dir}/conf` },
			encoding: "utf8",
		});
	}
	const open = (dir: string) => openStore(dbPath(`${dir}/state`));
	const scratch = () => mkdtempSync(`${tmpdir()}/chamberlain-afk-`);
	const queued = (dir: string, id = "Q-abcd1", extra: Partial<Question> = {}) => {
		mkdirSync(`${dir}/state`, { recursive: true });
		const s = open(dir);
		askQuestion(s, {
			id,
			kind: "only-you",
			title: `question ${id}`,
			context: "",
			options: [{ label: "A" }, { label: "B" }],
			thread: "T",
			server: "main",
			createdAt: new Date().toISOString(),
			...extra,
		});
		s.close();
		return id;
	};

	test("stores each shape from --thread --server and from the positional card thread", () => {
		const dir = scratch();
		const q = queued(dir);
		for (const [label, id] of SHAPES) {
			const byFlag = cli(
				dir,
				"hold",
				`flag-${label}`,
				"waits on the operator",
				"--thread",
				id,
				"--server",
				"main",
				"--item",
				q,
			);
			expect([label, byFlag.status, byFlag.stderr]).toEqual([label, 0, ""]);
			const byCard = cli(
				dir,
				"hold",
				`card-${label}`,
				"waits on the operator",
				"",
				id,
				"--server",
				"second",
				"--item",
				q,
			);
			expect([label, byCard.status, byCard.stderr]).toEqual([label, 0, ""]);
		}
		const store = open(dir);
		const openHolds = heldOpen(store);
		for (const [label, id] of SHAPES) {
			expect(openHolds.find((h) => h.thread === `flag-${label}`)).toMatchObject({
				server: "main",
				ref: { threadId: id },
			});
			expect(openHolds.find((h) => h.thread === `card-${label}`)).toMatchObject({ server: "second", threadId: id });
		}
		store.close();
	}, 60_000);

	test("a bad thread id exits 2 with the usage and writes nothing", () => {
		const dir = scratch();
		const q = queued(dir);
		for (const id of [
			"a b",
			"th-abc1\n",
			"../etc/passwd",
			"$(id)",
			"a".repeat(81),
			`thread:subagent:${"z".repeat(500)}`,
		]) {
			for (const args of [
				["hold", "A", "waits", "--thread", id, "--server", "main", "--item", q],
				["hold", "A", "waits", "", id, "--server", "main", "--item", q],
			] as const) {
				const r = cli(dir, ...args);
				expect([JSON.stringify(id), r.status]).toEqual([JSON.stringify(id), 2]);
				expect(r.stderr).toContain("usage: afk.ts hold");
			}
		}
		const store = open(dir);
		expect(heldOpen(store)).toHaveLength(0);
		store.close();
	}, 60_000);
});
