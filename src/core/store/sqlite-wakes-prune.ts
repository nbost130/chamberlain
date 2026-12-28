/** Retention pruning for the wake outbox: in-transaction graph walk matching `isDischarged` in steward-discharge.ts. */

import { RECEIPT_CLOCK_MARGIN_MS } from "../steward/steward-discharge.ts";
import type { Db, Row } from "./sqlite-db.ts";

type Candidate = { id: number; receiver: string | null; status: string };
type TransferCutoff = { receiptHw: number; openedAt: number };
type LedgerEntry = { gen: number; origin: string; expiredAt: number | null };

type PruneGraph = {
	liveOutboxIds: Set<number>;
	membersByOutboxId: Map<number, string[]>;
	transferRootByItemId: Map<string, number>;
	openRoots: Set<number>;
	keepHop: Set<number>;
	ledger: Map<number, LedgerEntry>;
	hopSettled: Set<number>;
};

const MAX_DISCHARGE_DEPTH = 3;
const DELETE_CHUNK_SIZE = 500;

const LIVE_MEMBER_ITEMS_SQL = `SELECT ti.item_id, ti.orig_outbox_id, ti.root_outbox_id, m.outbox_id AS env_id
	FROM outbox_members m
	CROSS JOIN transfer_items ti ON ti.item_id = m.delivery_id`;

const LIVE_OUTBOX_ITEMS_SQL = `SELECT ti.item_id, ti.orig_outbox_id, ti.root_outbox_id, o.id AS env_id
	FROM outbox o
	CROSS JOIN transfer_items ti ON ti.item_id = o.delivery_id`;

const OPEN_TRANSFER_ROOTS_SQL = `SELECT ti.root_outbox_id
	FROM steward_transfers t
	CROSS JOIN transfer_items ti ON ti.from_gen = t.from_gen
	WHERE t.closed_at IS NULL`;

function pushEdge(edges: Map<number, number[]>, from: number, to: number): void {
	const list = edges.get(from);
	if (list) list.push(to);
	else edges.set(from, [to]);
}

function reachable(seeds: Iterable<number>, edges: Map<number, number[]>): Set<number> {
	const seen = new Set<number>(seeds);
	const queue = [...seen];
	for (let i = 0; i < queue.length; i++) {
		const id = queue[i];
		if (id === undefined) continue;
		const next = edges.get(id);
		if (!next) continue;
		for (const target of next) {
			if (!seen.has(target)) {
				seen.add(target);
				queue.push(target);
			}
		}
	}
	return seen;
}

function loadOutboxMaps(c: Db) {
	const liveOutboxIds = new Set<number>();
	for (const r of c.all("SELECT id FROM outbox")) liveOutboxIds.add(r.id as number);
	const membersByOutboxId = new Map<number, string[]>();
	for (const r of c.all("SELECT delivery_id, outbox_id FROM outbox_members")) {
		const outboxId = r.outbox_id as number;
		const list = membersByOutboxId.get(outboxId);
		if (list) list.push(r.delivery_id as string);
		else membersByOutboxId.set(outboxId, [r.delivery_id as string]);
	}
	return { liveOutboxIds, membersByOutboxId };
}

function loadTransferGraph(c: Db) {
	const transfers = new Map<number, TransferCutoff>();
	for (const r of c.all("SELECT from_gen, receipt_hw, opened_at FROM steward_transfers")) {
		transfers.set(r.from_gen as number, { receiptHw: r.receipt_hw as number, openedAt: r.opened_at as number });
	}
	const openRoots = new Set<number>();
	for (const r of c.all(OPEN_TRANSFER_ROOTS_SQL)) openRoots.add(r.root_outbox_id as number);

	const transferRootByItemId = new Map<string, number>();
	const descendantsOf = new Map<number, number[]>();
	const ancestorsOf = new Map<number, number[]>();
	const addLiveItem = (r: Row) => {
		const itemId = r.item_id as string;
		if (transferRootByItemId.has(itemId)) return;
		const origId = r.orig_outbox_id as number;
		const rootId = r.root_outbox_id as number;
		const envId = r.env_id as number;
		transferRootByItemId.set(itemId, rootId);
		pushEdge(descendantsOf, rootId, envId);
		pushEdge(ancestorsOf, envId, rootId);
		if (origId !== rootId) {
			pushEdge(descendantsOf, origId, envId);
			pushEdge(ancestorsOf, envId, origId);
		}
	};
	for (const r of c.all(LIVE_MEMBER_ITEMS_SQL)) addLiveItem(r);
	for (const r of c.all(LIVE_OUTBOX_ITEMS_SQL)) addLiveItem(r);
	return { transfers, openRoots, transferRootByItemId, descendantsOf, ancestorsOf };
}

function loadSettled(c: Db, liveOutboxIds: Set<number>, transfers: Map<number, TransferCutoff>) {
	const ledger = new Map<number, LedgerEntry>();
	const directSettled = new Set<number>();
	for (const r of c.all("SELECT outbox_id, gen, origin, expired_at FROM steward_deliveries")) {
		const outboxId = r.outbox_id as number;
		const expiredAt = (r.expired_at as number | null) ?? null;
		ledger.set(outboxId, { gen: r.gen as number, origin: r.origin as string, expiredAt });
		if (expiredAt !== null && liveOutboxIds.has(outboxId)) directSettled.add(outboxId);
	}
	for (const r of c.all("SELECT id, outbox_id, kind, recorded_at FROM steward_receipts")) {
		const outboxId = r.outbox_id as number;
		if (!liveOutboxIds.has(outboxId)) continue;
		const led = ledger.get(outboxId);
		if (!led) continue;
		const t = transfers.get(led.gen);
		const counts =
			t === undefined ||
			(r.id as number) <= t.receiptHw ||
			(r.kind === "t3-run" && (r.recorded_at as number) <= t.openedAt - RECEIPT_CLOCK_MARGIN_MS);
		if (counts) directSettled.add(outboxId);
	}
	return { ledger, directSettled };
}

function loadPruneGraph(c: Db): PruneGraph {
	const { liveOutboxIds, membersByOutboxId } = loadOutboxMaps(c);
	const { transfers, openRoots, transferRootByItemId, descendantsOf, ancestorsOf } = loadTransferGraph(c);
	const { ledger, directSettled } = loadSettled(c, liveOutboxIds, transfers);
	const claimSeeds = c
		.all(
			`SELECT DISTINCT m.outbox_id
			 FROM outbox_members m
			 JOIN claims c ON c.delivery_id = m.delivery_id
			 JOIN items i ON i.id = c.item_id
			 WHERE i.state != 'resolved'`,
		)
		.map((r) => r.outbox_id as number);
	return {
		liveOutboxIds,
		membersByOutboxId,
		transferRootByItemId,
		openRoots,
		keepHop: reachable(claimSeeds, descendantsOf),
		ledger,
		hopSettled: reachable(directSettled, ancestorsOf),
	};
}

function makeIsDischarged(graph: PruneGraph): (oid: number, depth?: number) => boolean {
	const memo = Array.from({ length: MAX_DISCHARGE_DEPTH }, () => new Map<number, boolean>());

	const isDischarged = (oid: number, depth = 0): boolean => {
		if (!graph.liveOutboxIds.has(oid) || graph.hopSettled.has(oid)) return true;
		if (depth >= MAX_DISCHARGE_DEPTH) return false;
		const cache = memo[depth];
		const cached = cache?.get(oid);
		if (cached !== undefined) return cached;
		const members = graph.membersByOutboxId.get(oid);
		const discharged =
			members !== undefined &&
			members.length > 0 &&
			members.every((deliveryId) => {
				const rootId = graph.transferRootByItemId.get(deliveryId);
				return rootId !== undefined && isDischarged(rootId, depth + 1);
			});
		cache?.set(oid, discharged);
		return discharged;
	};

	return isDischarged;
}

function isPrunable(
	row: Candidate,
	graph: PruneGraph,
	isDischarged: (oid: number, depth?: number) => boolean,
): boolean {
	if (graph.keepHop.has(row.id) || graph.openRoots.has(row.id)) return false;
	if (row.receiver !== null || row.status === "cancelled") return true;
	const led = graph.ledger.get(row.id);
	if (!led) return false;
	if (led.origin === "unrecoverable") return true;
	return isDischarged(row.id, 0);
}

function deleteOutboxIds(c: Db, ids: number[]): number {
	let deleted = 0;
	for (let i = 0; i < ids.length; i += DELETE_CHUNK_SIZE) {
		const chunk = ids.slice(i, i + DELETE_CHUNK_SIZE);
		const placeholders = chunk.map(() => "?").join(", ");
		deleted += c.run(`DELETE FROM outbox WHERE id IN (${placeholders})`, ...chunk).changes;
	}
	return deleted;
}

/**
 * Prunes terminal outbox rows finished before `before`, matching `isDischarged` in steward-discharge.ts verbatim.
 * Steward-lane delivered rows prune only when discharged (or directly `origin = 'unrecoverable'`); unledgered never.
 * Desk/cancelled rows prune unless kept by an unresolved claim (or its descendant proof envelopes) or an open transfer root.
 */
export function pruneWakes(c: Db, before: number): number {
	return c.tx(() => {
		const candidates = c.all(
			"SELECT id, receiver, status FROM outbox WHERE status IN ('delivered', 'cancelled') AND finished_at < ?",
			before,
		) as Candidate[];
		let deleted = 0;
		if (candidates.length) {
			const graph = loadPruneGraph(c);
			const isDischarged = makeIsDischarged(graph);
			const eligible = candidates.filter((row) => isPrunable(row, graph, isDischarged)).map((row) => row.id);
			if (eligible.length) deleted = deleteOutboxIds(c, eligible);
		}
		c.run("DELETE FROM steward_receipts WHERE outbox_id NOT IN (SELECT id FROM outbox)");
		return deleted;
	});
}
