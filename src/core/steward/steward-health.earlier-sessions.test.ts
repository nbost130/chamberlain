/** The format signal counts the last N graded replies across the thread's recent sessions (#171); context and rereads stay with the measured session. */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { assistant, fakeId, hook, row } from "../../testing/core-steward-health-fixtures.ts";
import type { Transcript } from "../adapter/adapter-inspect.ts";
import { parseContextGuard } from "../config/context-guard.ts";
import { guardedHealth } from "./steward-health.ts";
import { HEALTH_CONFIG as C } from "./steward-health-config.ts";

const PATTERN = "FORMAT CONTRACT[^\\n]*Last response (broke:|was clean)";
let dir: string;
let saved: string | undefined;

beforeEach(() => {
	dir = mkdtempSync(`${tmpdir()}/health-sessions-`);
	saved = process.env.CHAMBERLAIN_HEALTH_FORMAT_PATTERN;
	process.env.CHAMBERLAIN_HEALTH_FORMAT_PATTERN = PATTERN;
});
afterEach(() => {
	if (saved === undefined) delete process.env.CHAMBERLAIN_HEALTH_FORMAT_PATTERN;
	else process.env.CHAMBERLAIN_HEALTH_FORMAT_PATTERN = saved;
	rmSync(dir, { recursive: true, force: true });
});

const user = (timestamp: string) =>
	row({ type: "user", timestamp, message: { role: "user", content: "[chamberlain] wake" } });
const boundary = () => row({ type: "system", subtype: "compact_boundary", timestamp: "2026-12-15T00:00:00Z" });
/** `n` graded replies, the first `broken` of which broke. */
const graded = (n: number, broken = 0) => Array.from({ length: n }, (_, i) => hook(i, i < broken));
const readTool = (id: string, input: object) =>
	assistant(10, [{ type: "tool_use", id, name: "Read", input }], "2026-12-15T00:10:00Z");

const names = ["current", "earlier-1", "earlier-2", "earlier-3"];
const write = (name: string, lines: string[]) => {
	const path = `${dir}/${name}.jsonl`;
	writeFileSync(path, `${lines.join("\n")}\n`);
	return { path, session: fakeId(String(names.indexOf(name) + 1)) };
};

/** The measured session is \`current\`; \`earlier\` are its predecessors, newest first. */
const health = (current: string[], ...earlier: string[][]) => {
	const sessions = earlier.map((lines, i) => write(`earlier-${i + 1}`, lines));
	const me = write("current", current);
	const find = async (): Promise<Transcript> => ({
		path: me.path,
		session: me.session,
		thread: "steward",
		recent: async () => sessions,
	});
	return guardedHealth({ find, thread: "steward", policy: parseContextGuard(undefined) });
};

test("a fresh session with no graded reply yet reads the format grades of the sessions before it", async () => {
	const h = await health([user("2026-12-15T00:43:00Z"), assistant(20_000)], [...graded(4, 2)], [...graded(3, 1)]);
	expect(h.replies).toBe(7);
	expect(h.breaks).toBe(3);
	expect(h.replySessions).toBe(2);
	expect(h.elevated).toContain("format");
	expect(h.verdict).toBe("HAND OFF");
	expect(h.unknown).not.toContain("reply hook samples unavailable");
	expect(h.report).toContain("Format: 3/7 recent replies broke across 2 sessions");
});

test("the measured session's own grades count first, and the last N graded replies are all that count", async () => {
	// Newest session: 15 clean. The one before: 10 replies of which the oldest 5 broke. Only the 5 newest of those fit in the window of 20.
	const h = await health([user("2026-12-15T01:00:00Z"), ...graded(15)], [...graded(10, 5)], [...graded(10, 10)]);
	expect(h.replies).toBe(C.replies);
	expect(h.breaks).toBe(0);
	expect(h.replySessions).toBe(2);
	expect(h.elevated).not.toContain("format");
});

test("a session that already holds N graded replies is the whole count, and earlier sessions are not consulted", async () => {
	let asked = 0;
	const me = write("current", [user("2026-12-15T01:00:00Z"), ...graded(C.replies)]);
	const h = await guardedHealth({
		find: async () => ({
			path: me.path,
			session: me.session,
			thread: "steward",
			recent: async () => {
				asked++;
				return [];
			},
		}),
		policy: parseContextGuard(undefined),
	});
	expect(asked).toBe(0);
	expect(h.replies).toBe(C.replies);
	expect(h.replySessions).toBe(1);
});

test("a compaction still resets the count: in the measured session, nothing earlier is read; in an earlier one, the walk ends there", async () => {
	const after = await health([boundary(), ...graded(1)], [...graded(5, 5)]);
	expect(after.replies).toBe(1);
	expect(after.breaks).toBe(0);
	const earlierBoundary = await health(
		[user("2026-12-15T01:00:00Z"), assistant(10)],
		[...graded(2, 0)],
		[boundary(), ...graded(2, 2)],
		[...graded(9, 9)],
	);
	// Session 1 (2 clean) and session 2 after its boundary (2 broke); session 3 is before the reset and never counts.
	expect(earlierBoundary.replies).toBe(4);
	expect(earlierBoundary.breaks).toBe(2);
});

test("context size and rereads belong to the measured session; earlier sessions add nothing to them", async () => {
	const ownRead = (id: string) => readTool(id, { file_path: `/x/${fakeId("1")}.jsonl` });
	const h = await health(
		[user("2026-12-15T01:00:00Z"), assistant(33_000)],
		[assistant(150_000), ownRead("e1"), ownRead("e2"), ownRead("e3"), ...graded(2)],
	);
	expect(h.tokens).toBe(33_000);
	expect(h.peakTokens).toBe(33_000);
	expect(h.selfReads).toBe(0);
	expect(h.replies).toBe(2);
});

test("the report and the stored reading name the measured session and when it began", async () => {
	const h = await health([user("2026-12-15T00:43:10Z"), assistant(1000)]);
	expect(h.sessionStart).toBe("2026-12-15T00:43:10Z");
	expect(h.session).toBe(fakeId("1"));
	expect(h.report).toContain(`Measured session: ${fakeId("1")}, began 2026-12-15T00:43:10Z`);
});

test("an earlier transcript that cannot be read adds nothing and does not fail the check", async () => {
	const me = write("current", [user("2026-12-15T01:00:00Z"), assistant(10)]);
	const good = write("earlier-1", graded(3, 3));
	const h = await guardedHealth({
		find: async () => ({
			path: me.path,
			session: me.session,
			thread: "steward",
			recent: async () => [{ path: `${dir}/gone.jsonl`, session: fakeId("9") }, good],
		}),
		policy: parseContextGuard(undefined),
	});
	expect(h.replies).toBe(3);
	expect(h.breaks).toBe(3);
	expect(h.replySessions).toBe(1);
});

test("an adapter that lists no earlier sessions keeps the single-session count, and says there are no samples", async () => {
	const me = write("current", [user("2026-12-15T01:00:00Z"), assistant(10)]);
	const h = await guardedHealth({
		find: async () => ({ path: me.path, session: me.session, thread: "steward" }),
		policy: parseContextGuard(undefined),
	});
	expect(h.replies).toBe(0);
	expect(h.unknown).toContain("reply hook samples unavailable");
});

test("with no format pattern configured the earlier sessions are never read", async () => {
	delete process.env.CHAMBERLAIN_HEALTH_FORMAT_PATTERN;
	let asked = 0;
	const me = write("current", [user("2026-12-15T01:00:00Z"), assistant(10)]);
	const h = await guardedHealth({
		find: async () => ({
			path: me.path,
			session: me.session,
			thread: "steward",
			recent: async () => {
				asked++;
				return [];
			},
		}),
		policy: parseContextGuard(undefined),
	});
	expect(asked).toBe(0);
	expect(h.unknown).not.toContain("reply hook samples unavailable");
});

test("a session an adapter lists twice, or lists as the measured one, is counted once", async () => {
	const me = write("current", [user("2026-12-15T01:00:00Z"), ...graded(2, 1)]);
	const earlier = write("earlier-1", graded(3, 3));
	const h = await guardedHealth({
		find: async () => ({
			path: me.path,
			session: me.session,
			thread: "steward",
			recent: async () => [me, earlier, earlier],
		}),
		policy: parseContextGuard(undefined),
	});
	expect(h.replies).toBe(5);
	expect(h.breaks).toBe(4);
	expect(h.replySessions).toBe(2);
});

test("an adapter's own meter supplies the session's start when no transcript is read", async () => {
	const h = await guardedHealth({
		meter: { rows: [], quality: { threadRereads: 0, sessionStart: "2026-12-15T00:43:00Z" } },
		thread: "steward",
		probe: { readable: true, contextSession: "provider-thread:abcdef0123456789" },
		policy: parseContextGuard(undefined),
	});
	expect(h.sessionStart).toBe("2026-12-15T00:43:00Z");
	expect(h.report).toContain("Measured session: provider-thread:abcdef0123456789, began 2026-12-15T00:43:00Z");
});
