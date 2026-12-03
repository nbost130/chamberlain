/**
 * `steward_wake_usage` stopped getting rows on 2026-11-21 (#151). First the transcript collector failed every minute for a Steward whose
 * provider keeps no Claude transcript (6,265 errors to 2026-11-26); then the turn-record collector replaced it (#140) and wrote only the
 * state table's `steward-meter:` keys, so a Claude wake wrote nothing to the table at all. These tests read the table itself.
 */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { useCoreEngineFixtures } from "../../testing/core-engine-fixtures.ts";
import { createFakeAdapter } from "../../testing/fake-adapter.ts";
import { NO_TRANSCRIPT } from "../adapter/adapter-inspect.ts";
import { openStore } from "../store/sqlite-store.ts";
import { createEngine } from "./engine.ts";

const { rig } = useCoreEngineFixtures(createEngine);
const STEWARD = "steward-test";
const SESSION = "dddddddd-dddd-dddd-dddd-dddddddddddd";
const question = {
	type: "user_input_request" as const,
	requestId: "req-1",
	label: "Pick",
	questions: [{ question: "Merge now?", options: [{ label: "Yes" }, { label: "No" }] }],
};

/** A Claude Code transcript of one delivered wake: the prompt T3 ran (the wake's own text inside the command args), then two model requests. */
function claudeTranscript(dir: string, session: string, wakeMessage: string): string {
	const folder = `${dir}/projects/steward`;
	mkdirSync(folder, { recursive: true });
	const path = `${folder}/${session}.jsonl`;
	const row = (o: object) => JSON.stringify({ isSidechain: false, sessionId: session, ...o });
	const reply = (id: string, at: string, input: number) =>
		row({
			type: "assistant",
			timestamp: at,
			uuid: `a-${id}`,
			message: {
				id,
				model: "claude-test",
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				usage: { input_tokens: 3, cache_read_input_tokens: input, cache_creation_input_tokens: 10, output_tokens: 20 },
			},
		});
	writeFileSync(
		path,
		[
			row({
				type: "user",
				timestamp: "2026-12-02T10:00:00.000Z",
				uuid: "u-wake",
				message: {
					role: "user",
					content: `<command-message>steward-wake</command-message>\n<command-name>/steward-wake</command-name>\n<command-args>hook\n\n<webhook-data-aa11>${wakeMessage}</webhook-data-aa11></command-args>`,
				},
			}),
			reply("m1", "2026-12-02T10:00:05.000Z", 30_000),
			reply("m2", "2026-12-02T10:00:09.000Z", 31_000),
		].join("\n"),
	);
	return path;
}

function tableRows(dbPath: string) {
	using db = new Database(dbPath, { readonly: true });
	return db
		.query("SELECT kind, delivery_id AS deliveryId, requests, context_start AS contextStart FROM steward_wake_usage")
		.all() as { kind: string; deliveryId: string; requests: number; contextStart: number | null }[];
}

async function deliveredWake(capabilities: readonly ("stewardMeter" | "transcriptPath")[]) {
	const dir = mkdtempSync(`${tmpdir()}/chamberlain-usage-`);
	const dbPath = `${dir}/chamberlain.db`;
	const adapter = createFakeAdapter({ capabilities });
	const r = rig({ store: openStore(dbPath), adapter, steward: STEWARD, housekeeping: true, stewardTokens: true });
	r.fake.threads.set("t1", { lastMessage: "Which one?", waiting: [question] });
	r.fake.emit({
		kind: "needs_input",
		thread: { id: "t1", title: "Thread t1", status: "waiting", pendingRequestId: "req-1" },
	});
	await r.until("the wake", () => r.fake.wakes.length === 1);
	return { r, dir, dbPath, wake: r.fake.wakes[0]!, adapter };
}

test("a delivered Claude wake writes a usage row to steward_wake_usage, with its calls and the context at the first", async () => {
	const { r, dir, dbPath, wake, adapter } = await deliveredWake(["transcriptPath"]);
	try {
		const path = claudeTranscript(dir, SESSION, wake.message);
		adapter.transcriptPath = async () => ({ path, session: SESSION, thread: STEWARD });
		await r.engine.tick();
		const rows = tableRows(dbPath);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ deliveryId: wake.deliveryId, requests: 2, contextStart: 30_013 });
		expect(r.events.some((e) => e.event === "steward-usage-error")).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("with the provider-neutral turn records on as well, the Claude wake still writes its table row", async () => {
	const { r, dir, dbPath, wake, adapter } = await deliveredWake(["stewardMeter", "transcriptPath"]);
	try {
		adapter.stewardMeter = () => ({ rows: [] });
		const path = claudeTranscript(dir, SESSION, wake.message);
		adapter.transcriptPath = async () => ({ path, session: SESSION, thread: STEWARD });
		await r.engine.tick();
		expect(tableRows(dbPath).map((x) => x.deliveryId)).toEqual([wake.deliveryId]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a Steward on a provider with no Claude transcript is not an error, and its turn records are still collected", async () => {
	const { r, dir, adapter } = await deliveredWake(["stewardMeter", "transcriptPath"]);
	try {
		adapter.stewardMeter = () => ({
			rows: [
				{ session: "p1", wakeKey: "1", kind: "wake", startedAt: 1, endedAt: 2, compactions: 0, source: "turn record" },
			],
		});
		adapter.transcriptPath = async () => {
			throw Object.assign(Error("Steward Claude identity unavailable"), { code: NO_TRANSCRIPT });
		};
		await r.engine.tick();
		expect(r.events.some((e) => e.event === "steward-usage-error")).toBe(false);
		expect(r.store.usage.list()).toMatchObject([{ session: "p1", wakeKey: "1", source: "turn record" }]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a transcript that fails for any other reason is still reported", async () => {
	const { r, dir, adapter } = await deliveredWake(["transcriptPath"]);
	try {
		adapter.transcriptPath = async () => {
			throw Error("disk unreadable");
		};
		await r.engine.tick();
		expect(r.events.some((e) => e.event === "steward-usage-error")).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
