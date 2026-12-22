import { Database } from "bun:sqlite";
import type { StewardMeterRead, StewardQuality } from "../../core/adapter/steward-meter.ts";
import { HEALTH_CONFIG } from "../../core/steward/steward-health-config.ts";
import { type MeterTurn, meterTurns, TURN_LIMIT, turnRow } from "./meter-turns.ts";
import { threadReadKey } from "./transcript.ts";

const ITEM_LIMIT = 2048;
const ITEM_BUDGET = 12_000;
/**
 * One turn's tool calls, found by the run they are filed under. T3 dropped its index on `provider_turn_id` (migration 136), so a lookup by turn
 * alone reads the whole table, once per turn, on the daemon's only thread (#202); the thread's own indexes would read the whole thread each time.
 */
const ITEMS = `SELECT type, json_extract(payload_json, '$.toolName') AS tool,
	case when length(json_extract(payload_json, '$.input')) <= 16384
		then json_extract(payload_json, '$.input') end AS input,
	json_extract(payload_json, '$.startedAt') AS started
	FROM orchestration_v2_projection_turn_items
	WHERE run_id = ? AND +provider_turn_id = ? AND +thread_id = ?
	AND +type IN ('dynamic_tool', 'command_execution')
	ORDER BY ordinal LIMIT ?`;

/** Read boundaries once with the thread/type index, independently of the budget for tool arguments. */
const COMPACTED = `SELECT DISTINCT provider_turn_id AS turn FROM orchestration_v2_projection_turn_items
	WHERE thread_id = ? AND type = 'compaction' AND status = 'completed'
	AND +provider_turn_id IN (SELECT value FROM json_each(?))`;

/** Count completed turns for the active session on its own index so older sessions past TURN_LIMIT do not look like missing active-session history. */
const SESSION_TURNS = `SELECT count(*) AS total FROM orchestration_v2_projection_provider_turns
	WHERE provider_thread_id = ? AND +thread_id = ? AND completed_at IS NOT NULL`;

type Item = {
	type: string;
	tool: string | null;
	input: string | null;
	started: string | null;
};

function toolCall(item: Item) {
	if (item.type === "command_execution") return { name: "Bash", args: { command: item.input } };
	const input = item.input ? JSON.parse(item.input) : {};
	return { name: item.tool ?? "", args: input && typeof input === "object" ? input : {} };
}

function ownTranscriptRead(name: string, args: Record<string, unknown>, session: string, deliveryId?: string) {
	const query = String(args.command ?? args.pattern ?? "");
	if (deliveryId && query.includes(deliveryId)) return false;
	if (name === "Read") return String(args.file_path ?? "").endsWith(`/${session}.jsonl`);
	return (
		name === "Bash" &&
		/\b(cat|tail|head|sed|rg|grep|readFileSync|readFile)\b/.test(query) &&
		query.includes(`${session}.jsonl`)
	);
}

function observations(items: Item[], turn: MeterTurn, deliveryId?: string) {
	const reads: { key: string; at: number }[] = [];
	let selfReads = 0;
	for (const item of items) {
		const { name, args } = toolCall(item);
		const key = threadReadKey(name, args);
		if (key) reads.push({ key, at: Date.parse(item.started ?? "") });
		if (
			turn.driver === "claudeAgent" &&
			turn.nativeSession &&
			ownTranscriptRead(name, args, turn.nativeSession, deliveryId)
		)
			selfReads++;
	}
	return { reads, selfReads };
}

function qualityOf(
	turns: ReturnType<typeof inspectTurn>[],
	active: string,
	sessionTurns: number,
): StewardQuality | undefined {
	const own = turns.filter((t) => t.turn.session === active);
	if (!own.length) return undefined;
	const boundaryIndex = own.findIndex((t) => t.row.compactions > 0);
	const boundary = boundaryIndex < 0 ? undefined : own[boundaryIndex]?.turn.completed;
	const recent = (boundaryIndex < 0 ? own : own.slice(0, boundaryIndex)).reverse();
	const canReadSelf = own[0]?.row.nativeSession !== undefined;
	const reads = recent.flatMap((t) => t.reads).sort((a, b) => a.at - b.at);
	const previous = new Map<string, number>();
	let threadRereads = 0;
	let incomplete = (!boundary && own.length < sessionTurns) || recent.some((t) => t.truncated);
	for (const { key, at } of reads) {
		if (!Number.isFinite(at)) {
			incomplete = true;
			continue;
		}
		const prior = previous.get(key);
		if (prior !== undefined && at - prior <= HEALTH_CONFIG.windowMs) threadRereads++;
		previous.set(key, at);
	}
	const selfReads = recent.reduce(
		(n, t, i) => n + ((boundary && i < 2) || ["handoff", "steward-handoff"].includes(t.row.kind) ? 0 : t.selfReads),
		0,
	);
	return {
		threadRereads,
		...(canReadSelf ? { selfReads } : {}),
		...(boundary ? { boundary } : {}),
		...(own.at(-1) ? { sessionStart: own.at(-1)?.turn.started } : {}),
		...(incomplete ? { unknown: "turn-item coverage incomplete" } : {}),
	};
}

function inspectTurn(t: MeterTurn, items: Item[], limit: number, compacted: boolean) {
	const row = turnRow(t, compacted);
	const complete = limit > 0 && items.length <= limit;
	const truncated = !complete || items.some((i) => i.input === null);
	const { reads, selfReads } = observations(items.slice(0, limit), t, row.deliveryId);
	if (truncated) row.unknown = [row.unknown, "tool fields incomplete"].filter(Boolean).join("; ");
	if (complete) row.toolCalls = items.length;
	if (!truncated) row.threadReads = reads.length;
	return { turn: t, row, reads, selfReads, truncated };
}

function readMeter(db: Database, thread: string, since: number, quality: boolean): StewardMeterRead {
	const turns = meterTurns(db, thread, since);
	const active = quality
		? db
				.query<{ session: string }, [string]>(
					"SELECT active_provider_thread_id AS session FROM orchestration_v2_projection_threads WHERE thread_id = ?",
				)
				.get(thread)
		: undefined;
	const selected = turns.slice(0, TURN_LIMIT);
	const compacted = new Set(
		db
			.query<{ turn: string }, [string, string]>(COMPACTED)
			.all(thread, JSON.stringify(selected.map((t) => t.id)))
			.map((row) => row.turn),
	);
	const items = db.query<Item, [string, string, string, number]>(ITEMS);
	let remaining = ITEM_BUDGET;
	const records = selected.map((t) => {
		// Quality is judged on the active session alone, so an older session's items are not read: on a live database that was 18 s of cold reads.
		// A turn with no run has no lookup that is not a scan: its items are not read, and the row says so.
		const limit = !t.run || (quality && t.session !== active?.session) ? 0 : Math.min(ITEM_LIMIT, remaining);
		const rows = t.run && limit > 0 ? items.all(t.run, t.id, thread, limit + 1) : [];
		remaining = Math.max(0, remaining - rows.length);
		return inspectTurn(t, rows, limit, compacted.has(t.id));
	});
	const rows = records.map((r) => r.row).filter((r) => r.startedAt <= r.endedAt);
	const partial = turns.length > TURN_LIMIT || rows.length !== records.length ? "turn history incomplete" : undefined;
	if (!quality) return { rows, partial };
	const sessionTurns = active
		? (db.query<{ total: number }, [string, string]>(SESSION_TURNS).get(active.session, thread)?.total ?? 0)
		: 0;
	return { rows, partial, quality: active ? qualityOf(records, active.session, sessionTurns) : undefined };
}

/** Bound all reads to one thread and one SQLite snapshot. No input text or tool arguments leave the adapter. */
export function t3Meter(dbPath: string, thread: string, since: number, quality = false): StewardMeterRead {
	try {
		using db = new Database(dbPath, { readonly: true });
		return db.transaction(() => readMeter(db, thread, since, quality))();
	} catch {
		return { unknown: "turn records unavailable" };
	}
}
