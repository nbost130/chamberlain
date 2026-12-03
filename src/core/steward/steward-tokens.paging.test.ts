/** More new Steward sessions than one run examines (a fresh-context wake is its own session, #151): none is skipped, whatever the order they were written. */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memStore } from "../../testing/store.ts";
import { USAGE_INTERVAL_MS, USAGE_KEY, usageTicker } from "./steward-tokens.ts";

const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** One session file with one delivered wake and one model request, modified at `at`. */
function session(dir: string, n: number, at: number, wake = true): string {
	const id = `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
	const path = join(dir, `${id}.jsonl`);
	const row = (o: object) => JSON.stringify({ isSidechain: false, sessionId: id, ...o });
	writeFileSync(
		path,
		[
			row({
				type: "user",
				timestamp: new Date(at).toISOString(),
				uuid: `u${n}`,
				message: {
					role: "user",
					content: `<command-message>steward-wake</command-message>\n<command-name>/steward-wake</command-name>\n<command-args>hook\n\n<webhook-data-aa11>${wake ? "[chamberlain] turn_ended: x" : "plain chat"}\ndelivery id: w${n} (the same id again is a repeat: do not act on it twice)</webhook-data-aa11></command-args>`,
				},
			}),
			row({
				type: "assistant",
				timestamp: new Date(at + 1000).toISOString(),
				uuid: `a${n}`,
				message: {
					id: `m${n}`,
					model: "claude-test",
					role: "assistant",
					content: [{ type: "text", text: "ok" }],
					usage: { input_tokens: 1, cache_read_input_tokens: 10, cache_creation_input_tokens: 1, output_tokens: 1 },
				},
			}),
		].join("\n"),
	);
	utimesSync(path, at / 1000, at / 1000);
	return path;
}

test("202 new sessions are all collected, oldest first, in two runs: the checkpoint never passes a session not yet examined", async () => {
	const dir = mkdtempSync(join(tmpdir(), "chamberlain-paging-"));
	dirs.push(dir);
	mkdirSync(dir, { recursive: true });
	const base = Date.parse("2026-12-02T10:00:00Z");
	const paths = Array.from({ length: 202 }, (_, i) => session(dir, i + 1, base + i * 1000));
	const current = paths.at(-1) as string;
	const store = memStore();
	// Every row the collector writes, by session: the same session written twice is a duplicate write.
	const written: string[] = [];
	const upsert = store.usage.upsert.bind(store.usage);
	store.usage.upsert = (rows) => {
		written.push(...rows.map((r) => r.session));
		upsert(rows);
	};
	let now = base + 3 * 60 * 60_000;
	const tick = usageTicker({
		store,
		now: () => now,
		find: async () => ({ path: current, session: current.slice(-42, -6), thread: "steward-thread" }),
	});
	const seen = () => new Set(store.usage.list().map((r) => r.session));
	await tick();
	expect(seen().has("00000000-0000-0000-0000-000000000001")).toBe(true);
	expect(seen().has("00000000-0000-0000-0000-000000000201")).toBe(false);
	expect(store.state.get<{ more?: boolean }>(USAGE_KEY)?.more).toBe(true);
	// the very next run (a minute later, not an hour) takes the rest
	now += 60_000;
	await tick();
	expect(seen().size).toBe(202);
	// 200 on the first run and the last 2 on the second, the current session among them: each written exactly once, none twice.
	expect(written).toHaveLength(202);
	expect(new Set(written).size).toBe(202);
	expect(store.state.get<{ more?: boolean }>(USAGE_KEY)?.more).toBeUndefined();
	// and a finished pass waits its interval again
	const before = store.state.get(USAGE_KEY);
	now += 60_000;
	await tick();
	expect(store.state.get(USAGE_KEY)).toEqual(before);
	now += USAGE_INTERVAL_MS;
	session(dir, 203, now - 5000);
	await tick();
	expect(seen().has("00000000-0000-0000-0000-000000000203")).toBe(true);
});

test("a session file with no wake in it is examined, counted toward the page, and never read into the rows", async () => {
	const dir = mkdtempSync(join(tmpdir(), "chamberlain-paging-"));
	dirs.push(dir);
	const base = Date.parse("2026-12-02T10:00:00Z");
	const chat = session(dir, 1, base, false);
	writeFileSync(chat, readableChat(chat));
	const real = session(dir, 2, base + 1000);
	const store = memStore();
	await usageTicker({
		store,
		now: () => base + 60 * 60_000,
		find: async () => ({ path: real, session: real.slice(-42, -6), thread: "steward-thread" }),
	})();
	expect([...new Set(store.usage.list().map((r) => r.session))]).toEqual(["00000000-0000-0000-0000-000000000002"]);
});

/** A transcript with a chat turn only, no wake header anywhere in it. */
function readableChat(path: string): string {
	const id = path.slice(-42, -6);
	return JSON.stringify({
		isSidechain: false,
		sessionId: id,
		timestamp: "2026-12-02T10:00:00.000Z",
		type: "user",
		uuid: "u",
		message: { role: "user", content: "just a chat message" },
	});
}
