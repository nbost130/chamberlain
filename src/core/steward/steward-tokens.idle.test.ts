/** The hourly usage collector when it has nothing to read, or cannot resolve what to read (#151): it neither hammers nor stays silent. */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureText, session } from "../../testing/core-steward-tokens-fixtures.ts";
import { memStore } from "../../testing/store.ts";
import { NO_TRANSCRIPT } from "../adapter/adapter-inspect.ts";
import { USAGE_INTERVAL_MS, USAGE_KEY, usageTicker } from "./steward-tokens.ts";

describe("the daemon's collector, when there is nothing to read", () => {
	const dir = () => mkdtempSync(join(tmpdir(), "chamberlain-tokens-"));
	const noTranscript = (calls: { n: number }) => async () => {
		calls.n++;
		throw Object.assign(Error("no transcript"), { code: NO_TRANSCRIPT });
	};
	test("a Steward with no transcript is not tried again before an interval has passed, and is never an error", async () => {
		const store = memStore();
		const calls = { n: 0 };
		let now = Date.parse("2026-11-10T12:00:00Z");
		const tick = usageTicker({ store, now: () => now, find: noTranscript(calls) });
		await tick();
		await tick();
		now += USAGE_INTERVAL_MS / 2;
		await tick();
		expect(calls.n).toBe(1);
		now += USAGE_INTERVAL_MS;
		await tick();
		expect(calls.n).toBe(2);
	});
	test("a transcript that cannot be resolved is reported once an interval, not once a minute, and the last good read is kept", async () => {
		const store = memStore();
		const old = join(dir(), `${session}.jsonl`);
		writeFileSync(old, fixtureText);
		let now = Date.parse("2026-11-10T12:00:00Z");
		let broken = false;
		let calls = 0;
		const tick = usageTicker({
			store,
			now: () => now,
			find: async () => {
				calls++;
				if (broken) throw Error("no Steward thread is set");
				return { path: old, session, thread: "steward-thread" };
			},
		});
		await tick();
		const good = store.state.get<{ at: string; path: string }>(USAGE_KEY)!;
		broken = true;
		now += USAGE_INTERVAL_MS;
		await expect(tick()).rejects.toThrow("no Steward thread is set");
		for (let minute = 1; minute < 30; minute++) {
			now += 60_000;
			await tick();
		}
		expect(calls).toBe(2);
		expect(store.state.get<{ at: string; path: string }>(USAGE_KEY)).toMatchObject({ path: good.path });
		now += USAGE_INTERVAL_MS;
		await expect(tick()).rejects.toThrow();
		expect(calls).toBe(3);
	});
});
