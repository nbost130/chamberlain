/** Retention pruning for the wake outbox: in-transaction graph walk matching `isDischarged` in steward-discharge.ts. */

import { MAX_DISCHARGE_DEPTH, RECEIPT_CLOCK_MARGIN_MS } from "../steward/steward-discharge.ts";
import type { Db, Row } from "./sqlite-db.ts";

type Candidate = { id: number; receiver: string | null; status: string };
type TransferCutoff = { receiptHw: number; openedAt: number };
type LedgerEntry = { gen: number; origin: string; expiredAt: number | null };

type PruneGraph = {
	liveOutboxIds: Set<number>;
	membersByOutboxId: Map<number, string[]>;
	transferRootByItemId: Map<string, number>;
	envByItemId: Map<string, number>;
	splitGroupsByOrig: Map<number, string[][]>;
	openKeep: Set<number>;
	keepHop: Set<number>;
	ledger: Map<number, LedgerEntry>;
	hopSettled: Set<number>;
};

const DELETE_CHUNK_SIZE = 500;

const IS_SPLIT_SQL = `EXISTS (
	SELECT 1 FROM transfer_items sib
	WHERE sib.from_gen = ti.from_gen AND sib.orig_outbox_id = ti.orig_outbox_id AND sib.item_id != ti.item_id
)`;

const LIVE_MEMBER_ITEMS_SQL = `SELECT ti.item_id, ti.from_gen, ti.orig_outbox_id, ti.root_outbox_id, m.outbox_id AS env_id, ${IS_SPLIT_SQL} AS is_split
	FROM outbox_members m
	CROSS JOIN transfer_items ti ON ti.item_id = m.delivery_id`;

const LIVE_OUTBOX_ITEMS_SQL = `SELECT ti.item_id, ti.from_gen, ti.orig_outbox_id, ti.root_outbox_id, o.id AS env_id, ${IS_SPLIT_SQL} AS is_split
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

function loadSplitGroups(c: Db, keys: Map<string, { fromGen: number; origId: number }>): Map<number, string[][]> {
	const groups = new Map<number, string[][]>();
	for (const { fromGen, origId } of keys.values()) {
		const ids = c
			.all("SELECT item_id FROM transfer_items WHERE from_gen = ? AND orig_outbox_id = ?", fromGen, origId)
			.map((r) => r.item_id as string);
		if (ids.length < 2) continue;
		const list = groups.get(origId);
		if (list) list.push(ids);
		else groups.set(origId, [ids]);
	}
	return groups;
}

function loadTransferGraph(c: Db) {
	const transfers = new Map<number, TransferCutoff>();
	const openGens = new Set<number>();
	for (const r of c.all("SELECT from_gen, receipt_hw, opened_at, closed_at FROM steward_transfers")) {
		const gen = r.from_gen as number;
		transfers.set(gen, { receiptHw: r.receipt_hw as number, openedAt: r.opened_at as number });
		if (r.closed_at === null || r.closed_at === undefined) openGens.add(gen);
	}
	const openKeep = new Set<number>();
	for (const r of c.all(OPEN_TRANSFER_ROOTS_SQL)) openKeep.add(r.root_outbox_id as number);

	const transferRootByItemId = new Map<string, number>();
	const envByItemId = new Map<string, number>();
	const descendantsOf = new Map<number, number[]>();
	const ancestorsOf = new Map<number, number[]>();
	const liveSplitKeys = new Map<string, { fromGen: number; origId: number }>();

	const addLiveItem = (r: Row) => {
		const itemId = r.item_id as string;
		if (transferRootByItemId.has(itemId)) return;
		const fromGen = r.from_gen as number;
		const origId = r.orig_outbox_id as number;
		const rootId = r.root_outbox_id as number;
		const envId = r.env_id as number;
		const isSplit = Boolean(r.is_split);
		transferRootByItemId.set(itemId, rootId);
		envByItemId.set(itemId, envId);
		if (isSplit && openGens.has(fromGen)) openKeep.add(envId);
		pushEdge(descendantsOf, rootId, envId);
		if (origId !== rootId) pushEdge(descendantsOf, origId, envId);
		if (isSplit) {
			liveSplitKeys.set(`${fromGen}:${origId}`, { fromGen, origId });
			return;
		}
		pushEdge(ancestorsOf, envId, rootId);
		if (origId !== rootId) pushEdge(ancestorsOf, envId, origId);
	};
	for (const r of c.all(LIVE_MEMBER_ITEMS_SQL)) addLiveItem(r);
	for (const r of c.all(LIVE_OUTBOX_ITEMS_SQL)) addLiveItem(r);
	const splitGroupsByOrig = loadSplitGroups(c, liveSplitKeys);
	return { transfers, openKeep, transferRootByItemId, envByItemId, splitGroupsByOrig, descendantsOf, ancestorsOf };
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

function expandDownwardSettled(
	settled: Set<number>,
	splitGroupsByOrig: Map<number, string[][]>,
	envByItemId: Map<string, number>,
	ancestorsOf: Map<number, number[]>,
): void {
	const groupDone = (group: string[]) =>
		group.every((itemId) => {
			const envId = envByItemId.get(itemId);
			return envId !== undefined && settled.has(envId);
		});
	let changed = splitGroupsByOrig.size > 0;
	while (changed) {
		changed = false;
		for (const [origId, groups] of splitGroupsByOrig) {
			if (settled.has(origId) || !groups.some(groupDone)) continue;
			for (const id of reachable([origId], ancestorsOf)) settled.add(id);
			changed = true;
		}
	}
}

function loadPruneGraph(c: Db): PruneGraph {
	const { liveOutboxIds, membersByOutboxId } = loadOutboxMaps(c);
	const { transfers, openKeep, transferRootByItemId, envByItemId, splitGroupsByOrig, descendantsOf, ancestorsOf } =
		loadTransferGraph(c);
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
	const hopSettled = reachable(directSettled, ancestorsOf);
	expandDownwardSettled(hopSettled, splitGroupsByOrig, envByItemId, ancestorsOf);
	for (const id of reachable(openKeep, descendantsOf)) if (hopSettled.has(id)) openKeep.add(id);
	return {
		liveOutboxIds,
		membersByOutboxId,
		transferRootByItemId,
		envByItemId,
		splitGroupsByOrig,
		openKeep,
		keepHop: reachable(claimSeeds, descendantsOf),
		ledger,
		hopSettled,
	};
}

function makeIsDischarged(graph: PruneGraph): (oid: number, depth?: number) => boolean {
	const memo = Array.from({ length: MAX_DISCHARGE_DEPTH + 1 }, () => new Map<number, boolean>());

	const bySplitGroup = (oid: number, depth: number, visiting: Set<number>): boolean =>
		graph.splitGroupsByOrig.get(oid)?.some((group) =>
			group.every((itemId) => {
				const envId = graph.envByItemId.get(itemId);
				return envId !== undefined && isDischarged(envId, depth, visiting);
			}),
		) ?? false;

	const byEnvelopeMembers = (oid: number, depth: number, visiting: Set<number>): boolean => {
		const members = graph.membersByOutboxId.get(oid);
		return (
			members !== undefined &&
			members.length > 0 &&
			members.every((deliveryId) => {
				const rootId = graph.transferRootByItemId.get(deliveryId);
				return rootId !== undefined && isDischarged(rootId, depth + 1, visiting);
			})
		);
	};

	const isDischarged = (oid: number, depth = 0, visiting = new Set<number>()): boolean => {
		if (visiting.has(oid)) return false;
		if (!graph.liveOutboxIds.has(oid) || graph.hopSettled.has(oid)) return true;
		const cache = memo[depth];
		const cached = cache?.get(oid);
		if (cached !== undefined) return cached;
		const nextVisiting = new Set(visiting);
		nextVisiting.add(oid);
		if (bySplitGroup(oid, depth, nextVisiting)) {
			cache?.set(oid, true);
			return true;
		}
		if (depth >= MAX_DISCHARGE_DEPTH) return false;
		const discharged = byEnvelopeMembers(oid, depth, nextVisiting);
		if (discharged || graph.splitGroupsByOrig.size === 0 || visiting.size === 0) cache?.set(oid, discharged);
		return discharged;
	};

	return (oid: number, depth = 0) => isDischarged(oid, depth);
}

function isPrunable(
	row: Candidate,
	graph: PruneGraph,
	isDischarged: (oid: number, depth?: number) => boolean,
): boolean {
	if (graph.keepHop.has(row.id) || graph.openKeep.has(row.id)) return false;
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
 * Desk/cancelled rows prune unless kept by an unresolved claim (or its descendant proof envelopes) or an open transfer (and its downward proof descendants).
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
