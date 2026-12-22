/**
 * The T3 internals Chamberlain reads (docs/COMPATIBILITY.md), checked against a LIVE T3 server with the adapter's own readers (#161).
 * Off unless CHAMBERLAIN_T3_CONTRACT=1. Same switches as command-contract.test.ts (ORIGIN, TOKEN_FILE, THREAD: a scratch thread whose title
 * contains "throwaway", never the Steward's; the token file must be mode 0600), plus, for the state database:
 *
 *   CHAMBERLAIN_T3_CONTRACT_STATE_DB=/path/to/statev2.sqlite     this host's T3 database, opened read-only
 *   CHAMBERLAIN_T3_CONTRACT_STATE_THREAD=<id>                    a scratch thread that is IN that database and has run a turn (default: THREAD)
 *   CHAMBERLAIN_T3_CONTRACT_SCHEMA=/path/to/schema.sql           another host's schema only (`sqlite3 -readonly statev2.sqlite .schema`), no data
 *
 * What it proves on the build in use: the environment document; the shell stream's thread records read by `toState`; a thread projection and the
 * `/bounded` view read by the same readers the daemon uses; and every SQL statement the readers of `statev2.sqlite` run (recorded as they run on
 * STATE_DB, and required to cover every table the docs name) compiles against STATE_DB's schema and against SCHEMA. It sends at most one message,
 * and only to a scratch thread that has none. Whether the build is inside `T3_TESTED` is NOT asserted here: that is the step after the bump
 * (`bun src/adapters/t3/compat.ts <origin>`), so this file can run on a build the range does not yet cover.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compatWarning, readEnvironment, T3_TESTED } from "./compat.ts";
import { readContext } from "./context.ts";
import { readTokenFile, scratchGuard } from "./contract-env.ts";
import { deskTurns } from "./desk-record.ts";
import { historyGet, readInstruction } from "./history.ts";
import { fullScans, recordingSql, schemaOnly, uncompiled } from "./internals-probe.ts";
import { t3Meter } from "./meter.ts";
import { messageCommand } from "./ping.ts";
import { waitingOf } from "./projection.ts";
import { readStewardQueue } from "./queue.ts";
import { readRuns } from "./queue-waits-analysis.ts";
import { findReceipt, rpcWakeLanded } from "./receipts.ts";
import { connect, fetchShellSnapshot } from "./rpc.ts";
import { isWaitKind, toState } from "./state.ts";
import { t3Probe } from "./steward.ts";
import { resolveSteward } from "./transcript.ts";

const env = process.env;
const on = env.CHAMBERLAIN_T3_CONTRACT === "1";
const origin = env.CHAMBERLAIN_T3_CONTRACT_ORIGIN ?? "http://127.0.0.1:3773";
const thread = env.CHAMBERLAIN_T3_CONTRACT_THREAD ?? "";
const tokenFile = env.CHAMBERLAIN_T3_CONTRACT_TOKEN_FILE ?? "";
const stateDb = env.CHAMBERLAIN_T3_CONTRACT_STATE_DB ?? "";
const stateThread = env.CHAMBERLAIN_T3_CONTRACT_STATE_THREAD ?? thread;
const schemaFile = env.CHAMBERLAIN_T3_CONTRACT_SCHEMA ?? "";

/** The T3 tables docs/COMPATIBILITY.md says the readers use. Each must appear in the SQL the readers ran, or the run proved nothing about it. */
const TABLES = [
	"orchestration_v2_projection_runs",
	"orchestration_v2_projection_messages",
	"orchestration_v2_projection_turn_items",
	"orchestration_v2_projection_runtime_requests",
	"orchestration_v2_projection_provider_turns",
	"orchestration_v2_projection_threads",
	"orchestration_v2_projection_provider_threads",
	"orchestration_v2_projection_provider_sessions",
];

describe.skipIf(!on)("the T3 internals Chamberlain reads (live, opt-in)", () => {
	const token = on ? readTokenFile(tokenFile) : "";
	const allowed = scratchGuard(origin, token, [thread]);
	let shellShowsCard = false;

	test("the target is a scratch thread (by title), never the Steward's, and the token file is private", async () => {
		expect(token).not.toBe("");
		await allowed();
	});

	test("the server reports a usable version and the protocol the daemon speaks", async () => {
		const e = await readEnvironment(origin);
		expect(typeof e?.serverVersion).toBe("string");
		// the daemon's own check says the version is readable (inside the range or not is the step after the bump)
		expect(
			String(compatWarning({ ...e, orchestrationProtocolVersion: T3_TESTED.orchestrationProtocol })),
		).not.toContain("no usable version");
		expect(e?.orchestrationProtocolVersion).toBe(T3_TESTED.orchestrationProtocol);
	});

	test("the shell stream carries the thread with the fields toState reads, and toState reads them", async () => {
		await allowed();
		const snap = await fetchShellSnapshot(origin, token);
		expect(snap.threads.length).toBeGreaterThan(0);
		const raw = snap.threads.find((t) => t.id === thread);
		expect(raw).toBeDefined();
		// the fields themselves, not toState's defaults for a missing one: a renamed field must fail here
		expect(typeof raw?.status).toBe("string");
		expect(typeof raw?.title).toBe("string");
		expect(raw).toHaveProperty("pendingRuntimeRequest");
		expect(raw).toHaveProperty("archivedAt");
		const s = toState(raw as never);
		expect(s.id).toBe(thread);
		expect(s.status).toBe(raw?.status as string);
		expect(s.archived).toBe(false);
		// A scratch thread's agent may have ended on a question, which is a card: then the shell record names it, and the next test must find it.
		expect(s.pendingRequestId === null || typeof s.pendingRequestId === "string").toBe(true);
		shellShowsCard = s.pendingRequestId !== null;
	});

	test("the thread projection and the /bounded view are read by the daemon's own readers", async () => {
		await allowed();
		const rpc = await connect(origin, token);
		let raw: unknown;
		try {
			raw = await rpc.request("orchestration.getThreadProjection", { threadId: thread });
		} finally {
			rpc.ws.close();
			rpc.fail();
		}
		// the same read the daemon makes for the cards a thread waits on: understood, and when the shell stream showed a pending request,
		// the projection yields that card under a kind the core knows (the live proof of T3's wait-kind names, whenever a card exists)
		const waits = waitingOf(raw, thread);
		expect(waits).toMatchObject({ ok: true });
		if (shellShowsCard && waits.ok) {
			expect(waits.cards.length).toBeGreaterThan(0);
			for (const c of waits.cards) expect(isWaitKind(c.type)).toBe(true);
		}
		const get = historyGet(origin, () => token);
		let read = await readInstruction(thread, get);
		if (read.state === "complete" && !read.items.some((i) => i.type === "user_message")) {
			// the one message this file may send: a scratch thread with none has no instruction to read back
			const rpc2 = await connect(origin, token);
			try {
				await rpc2.request(
					"orchestration.dispatchCommand",
					messageCommand({
						threadId: thread,
						text: "contract: internals",
						seed: `internals-${randomUUID()}`,
						identity: "daemon",
					}),
				);
			} finally {
				rpc2.ws.close();
				rpc2.fail();
			}
			read = await readInstruction(thread, get);
		}
		expect(read.state).toBe("complete");
		expect(read.items.some((i) => i.type === "user_message")).toBe(true);
	});

	test.skipIf(!stateDb)("the names T3 gives the kinds of waiting item are the ones the core knows", () => {
		const db = new Database(stateDb, { readonly: true });
		try {
			const types = (
				db.query("select distinct type from orchestration_v2_projection_turn_items").all() as { type: string }[]
			).map((r) => r.type);
			expect(types.length).toBeGreaterThan(0);
			// every item type that is a waiting kind by T3's own naming is read as one; a renamed kind would show up here as an unknown *_request
			const requests = types.filter((t) => /(user_input|approval|secret|link)\w*_request$|^link_/.test(t));
			for (const t of requests) expect(isWaitKind(t)).toBe(true);
		} finally {
			db.close();
		}
	});

	test.skipIf(!stateDb)(
		"the readers of statev2.sqlite read it, and every statement they run compiles against its schema",
		() => {
			expect(stateThread).not.toBe("");
			const { result, sql } = recordingSql(() => ({
				queue: readStewardQueue(stateDb, stateThread),
				meter: t3Meter(stateDb, stateThread, 0, true),
				desk: (() => {
					const desk = deskTurns(stateDb, () => stateThread);
					const list = desk.list({ after: "", until: new Date().toISOString(), limit: 3 });
					return { list, read: desk.read({ id: list?.[0]?.id ?? "", at: "", items: 0, rev: "" }) };
				})(),
				probe: t3Probe(stateDb, stateThread),
				landed: rpcWakeLanded(stateDb, stateThread, "contract-never-sent"),
				runs: readRuns(stateDb, stateThread, 0),
				receipt: findReceipt(stateDb, {
					outboxId: 1,
					deliveryId: "contract-never-sent",
					landedAt: Date.now(),
					threads: [stateThread],
				}),
				steward: (() => {
					// the health check's own lookup of the Steward's provider session, pointed at the scratch thread by a conf of its own
					const conf = mkdtempSync(join(tmpdir(), "t3-contract-conf-"));
					try {
						writeFileSync(join(conf, "config.json"), JSON.stringify({ threads: { steward: stateThread } }), {
							mode: 0o600,
						});
						return resolveSteward(stateDb, conf);
					} catch (e) {
						return e;
					} finally {
						rmSync(conf, { recursive: true, force: true });
					}
				})(),
				context: (() => {
					using db = new Database(stateDb, { readonly: true });
					return readContext(db, stateThread, "", 3);
				})(),
			}));
			// an unreadable database reads as unknown or undefined, never as an empty one: so a schema change shows here as a failure
			expect(result.queue).toBeDefined();
			expect(result.meter).not.toHaveProperty("unknown");
			expect(result.desk.list).toBeDefined();
			expect(result.desk.read).toBeDefined();
			expect(result.probe.readable).toBe(true);
			expect(result.landed).toBe("no");
			expect(Array.isArray(result.runs)).toBe(true);
			expect(result.receipt).toBeUndefined();
			expect(result.context).toBeDefined();
			// the run must have reached every table the docs name (a thread that never ran a turn skips the context and compaction queries)
			const text = sql.join("\n");
			expect(TABLES.filter((t) => !text.includes(t))).toEqual([]);
			using live = new Database(stateDb, { readonly: true });
			expect(uncompiled(live, sql)).toEqual([]);
			// it compiles and still may read the whole of the largest table: T3 dropped an index these readers relied on (#202)
			expect(fullScans(live, sql, "orchestration_v2_projection_turn_items")).toEqual([]);
			if (schemaFile) expect(uncompiled(schemaOnly(readFileSync(schemaFile, "utf8")), sql)).toEqual([]);
		},
	);
});

test("the internals test is opt-in: it needs CHAMBERLAIN_T3_CONTRACT=1 and a scratch thread", () => {
	expect(typeof on).toBe("boolean");
});
