/** The wake outbox, held wakes and confirmation challenges. */

import { exceedsEncodedCap } from "../steward/steward-types.ts";
import { type Db, type Row, required } from "./sqlite-db.ts";
import type { Store } from "./store.ts";
import type { Composed, HeldItem, Lane, OutboxRow, OutboxStatus, Parked, RightsStamp, WakeRow } from "./store-wakes.ts";

// ---- wakes --------------------------------------------------------------------------------------
/** The stamps a row or held item carries (migration 9): a JSON array, or nothing. Unreadable is treated as a stamp nothing matches, so the relay sends the full rights ahead of it: doubt sends them again. */
const stampsOf = (r: Row): { rights?: RightsStamp[] } => {
	if (r.rights_for === null || r.rights_for === undefined) return {};
	try {
		const v = JSON.parse(r.rights_for as string);
		if (Array.isArray(v) && v.length) return { rights: v as RightsStamp[] };
	} catch {}
	return { rights: [{ hash: "" }] };
};
const stampText = (w: { rights?: RightsStamp[] }) => (w.rights?.length ? JSON.stringify(w.rights) : null);
/** The kind, thread and receiver a wake row or held item carries, when it has them. */
const wakeTags = (r: Row): { kind?: string; thread?: string; receiver?: string } => ({
	...(r.kind ? { kind: r.kind as string } : {}),
	...(r.thread ? { thread: r.thread as string } : {}),
	...(r.receiver ? { receiver: r.receiver as string } : {}),
});
/**
 * A parked wake's record (migration 21). `held()` leaves out every row whose column is set, so a record that cannot be read must not
 * become "no record" (the wake would be in neither list and never sent): it is a record due at once, which the next tick releases.
 */
const parkedOf = (r: Row): { parked?: Parked } => {
	if (r.parked === null || r.parked === undefined) return {};
	let v: Partial<Parked> | null = null;
	try {
		v = JSON.parse(r.parked as string) as Partial<Parked> | null;
	} catch {}
	const at = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : undefined);
	return {
		parked: {
			releaseAt: at(v?.releaseAt) ?? 0,
			lastWriteAt: at(v?.lastWriteAt) ?? (r.queued_at as number),
			server: typeof v?.server === "string" ? v.server : "",
			requestIds: Array.isArray(v?.requestIds) ? v.requestIds.filter((x): x is string => typeof x === "string") : [],
		},
	};
};
export const toHeld = (r: Row): HeldItem => ({
	deliveryId: r.delivery_id as string,
	message: (r.message as string | undefined) ?? "",
	queuedAt: r.queued_at as number,
	...wakeTags(r),
	...stampsOf(r),
	...parkedOf(r),
});
export const toOutboxRow = (c: Db, r: Row): OutboxRow => ({
	id: r.id as number,
	deliveryId: r.delivery_id as string,
	message: r.message as string,
	...wakeTags(r),
	...stampsOf(r),
	createdAt: r.created_at as number,
	folded: r.folded as number,
	status: r.status as OutboxStatus,
	attempts: r.attempts as number,
	...(r.last_attempt_at !== null ? { lastAttemptAt: r.last_attempt_at as number } : {}),
	...(r.finished_at !== null ? { finishedAt: r.finished_at as number } : {}),
	...(r.attempt_gen !== null && r.attempt_gen !== undefined ? { attemptGen: r.attempt_gen as number } : {}),
	members: c.all("SELECT * FROM outbox_members WHERE outbox_id = ? ORDER BY queued_at, rowid", r.id).map(toHeld),
});
// Known: bound to a row, held, or tombstoned (delivered or cancelled, even after retention deleted its row).
const knownWake = (c: Db, id: string) =>
	c.one(
		"SELECT 1 AS x FROM outbox_members WHERE delivery_id = ? UNION ALL SELECT 1 FROM held_wakes WHERE delivery_id = ? UNION ALL SELECT 1 FROM wake_tombstones WHERE delivery_id = ?",
		id,
		id,
		id,
	) !== undefined;
const findWake = (c: Db, id: string) => {
	const r = c.one(
		"SELECT o.* FROM outbox o WHERE o.delivery_id = ? OR o.id = (SELECT outbox_id FROM outbox_members WHERE delivery_id = ?)",
		id,
		id,
	);
	return r ? toOutboxRow(c, r) : undefined;
};
/** The status of the row an id belongs to, or the outcome its tombstone kept once retention pruned that row. */
const wakeStatus = (c: Db, id: string): OutboxStatus | undefined =>
	findWake(c, id)?.status ??
	(c.one("SELECT outcome FROM wake_tombstones WHERE delivery_id = ?", id)?.outcome as OutboxStatus | undefined);
/** Inserts a row and binds its members, inside the caller's transaction. */
export function insertRow(c: Db, w: WakeRow & { folded?: number }, members: HeldItem[]): number {
	const id = c.run(
		"INSERT INTO outbox (delivery_id, message, kind, thread, receiver, rights_for, created_at, folded) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		w.deliveryId,
		w.message,
		w.kind ?? null,
		w.thread ?? null,
		w.receiver ?? null,
		stampText(w),
		w.queuedAt,
		w.folded ?? 0,
	).lastInsertRowid as number;
	for (const m of members)
		c.run(
			"INSERT INTO outbox_members (delivery_id, outbox_id, queued_at, kind, thread) VALUES (?, ?, ?, ?, ?)",
			m.deliveryId,
			id,
			m.queuedAt,
			m.kind ?? null,
			m.thread ?? null,
		);
	return id;
}

/**
 * Whether this connection's held-wakes reads leave out the news a fresh command claims (migration 22). Until the relay that runs the fresh lane turns it on
 * (`FreshStore.claimNews`, or minting a command) every read is main's exact query and no fresh table is read; it stays on. Only that relay composes, carries
 * or hands over held news, so no other connection (the page, the command line, which only display it) needs it.
 */
export type Claims = { active: boolean };

/** The held items a command with no result claims (read by `heldWakes`, so no selector can compose, carry or hand over a claimed item). */
export const CLAIMED_SQL = `SELECT j.value FROM wake_command c
	JOIN json_each(c.news_ids) j
	LEFT JOIN wake_command_result r ON r.command_id = c.command_id
	WHERE r.command_id IS NULL`;

/** The held wakes the relay composes (`parked` is NULL), or, with `parked`, the question cards held for the principal. */
const heldWakes = (c: Db, claims: Claims, lane?: Lane, parked = false): HeldItem[] => {
	// An item a command with no result carries is claimed by it (migration 22): no read of the held news sees it until that command is proven rejected.
	const only = parked
		? "parked IS NOT NULL"
		: claims.active
			? `parked IS NULL AND delivery_id NOT IN (${CLAIMED_SQL})`
			: "parked IS NULL";
	return (
		lane === undefined
			? c.all(`SELECT * FROM held_wakes WHERE ${only} ORDER BY seq`)
			: c.all(`SELECT * FROM held_wakes WHERE ${only} AND receiver IS ? ORDER BY seq`, lane)
	).map(toHeld);
};

function unparkWake(c: Db, id: string, now: number, message: string): OutboxRow | undefined {
	return c.tx(() => {
		const item = heldWakes(c, { active: false }, undefined, true).find((h) => h.deliveryId === id);
		if (!item) return undefined;
		const { parked: _parked, ...plain } = item;
		const rowId = insertRow(c, { ...plain, message, queuedAt: now }, [{ ...plain, message }]);
		c.run("DELETE FROM held_wakes WHERE delivery_id = ?", id);
		return toOutboxRow(c, required(c.one("SELECT * FROM outbox WHERE id = ?", rowId), `outbox row ${rowId}`));
	});
}

function holdWake(c: Db, w: HeldItem): boolean {
	return c.tx(() => {
		if (knownWake(c, w.deliveryId)) return false;
		c.run(
			"INSERT INTO held_wakes (delivery_id, message, queued_at, kind, thread, receiver, rights_for, parked) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			w.deliveryId,
			w.message,
			w.queuedAt,
			w.kind ?? null,
			w.thread ?? null,
			w.receiver ?? null,
			stampText(w),
			w.parked ? JSON.stringify(w.parked) : null,
		);
		return true;
	});
}

function composeHeld(
	c: Db,
	now: number,
	compose: (held: HeldItem[]) => Composed,
	readHeld: () => HeldItem[],
): OutboxRow | undefined {
	return c.tx(() => {
		const held = readHeld();
		if (!held.length) return undefined;
		const composed = compose(held);
		const members = held.filter((h) => composed.members.includes(h.deliveryId));
		const id = insertRow(c, { ...composed, queuedAt: now }, members);
		for (const m of members) c.run("DELETE FROM held_wakes WHERE delivery_id = ?", m.deliveryId);
		return toOutboxRow(c, required(c.one("SELECT * FROM outbox WHERE id = ?", id), `outbox row ${id}`));
	});
}

function outboxRows(c: Db, status: OutboxStatus | "all" = "pending", lane?: Lane): OutboxRow[] {
	return (
		lane === undefined
			? status === "all"
				? c.all("SELECT * FROM outbox ORDER BY id")
				: c.all("SELECT * FROM outbox WHERE status = ? ORDER BY id", status)
			: status === "all"
				? c.all("SELECT * FROM outbox WHERE receiver IS ? ORDER BY id", lane)
				: c.all("SELECT * FROM outbox WHERE status = ? AND receiver IS ? ORDER BY id", status, lane)
	).map((r) => toOutboxRow(c, r));
}

function retryWake(c: Db, id: string): OutboxStatus | "oversized" | undefined {
	return c.tx(() => {
		const r = findWake(c, id);
		if (r?.status !== "dead_letter") return r?.status;
		// Oversized frozen payloads must not re-enter the send path (R2): leave them dead_letter.
		// Distinct from success (which also returns the prior "dead_letter") so the CLI can refuse clearly (R3).
		if (exceedsEncodedCap(r.message, r.deliveryId)) return "oversized";
		c.run("UPDATE outbox SET status = 'pending', attempts = 0, finished_at = NULL WHERE id = ?", r.id);
		return r.status;
	});
}

function cancelWake(c: Db, id: string, now: number): OutboxStatus | undefined {
	return c.tx(() => {
		const r = findWake(c, id);
		if (r && (r.status === "pending" || r.status === "dead_letter"))
			c.run("UPDATE outbox SET status = 'cancelled', finished_at = ? WHERE id = ?", now, r.id);
		return r?.status;
	});
}

export const makeWakes = (c: Db, claims: Claims): Store["wakes"] => ({
	enqueue: (w) =>
		c.tx(() => {
			if (knownWake(c, w.deliveryId)) return false;
			insertRow(c, w, [w]);
			return true;
		}),
	hold: (w) => holdWake(c, w),
	held: (lane) => heldWakes(c, claims, lane),
	parked: (lane) => heldWakes(c, claims, lane, true),
	unpark: (id, now, message) => unparkWake(c, id, now, message),
	dropParked: (id) => c.run("DELETE FROM held_wakes WHERE delivery_id = ? AND parked IS NOT NULL", id).changes === 1,
	dropHeld: (id) =>
		c.run(
			claims.active
				? `DELETE FROM held_wakes WHERE delivery_id = ? AND parked IS NULL AND delivery_id NOT IN (${CLAIMED_SQL})`
				: "DELETE FROM held_wakes WHERE delivery_id = ? AND parked IS NULL",
			id,
		).changes === 1,
	compose: (now, compose, lane) => composeHeld(c, now, compose, () => heldWakes(c, claims, lane)),
	rows: (status, lane) => outboxRows(c, status, lane),
	find: (id) => findWake(c, id),
	byId: (id) => {
		const r = c.one("SELECT * FROM outbox WHERE id = ?", id);
		return r ? toOutboxRow(c, r) : undefined;
	},
	status: (id) => wakeStatus(c, id),
	isDelivered: (id) => wakeStatus(c, id) === "delivered",
	known: (id) => knownWake(c, id),
	beginAttempt: (id, now, expectGen) => beginAttemptRow(c, id, now, expectGen),
	refundAttempt: (id) => {
		c.run("UPDATE outbox SET attempts = attempts - 1 WHERE id = ? AND status = 'pending' AND attempts > 0", id);
	},
	finish: (id, status, now) =>
		c.run("UPDATE outbox SET status = ?, finished_at = ? WHERE id = ? AND status = 'pending'", status, now, id)
			.changes === 1,
	retry: (id) => retryWake(c, id),
	cancel: (id, now) => cancelWake(c, id, now),
	// Terminal rows only; Steward-lane delivered also need discharge or origin=unrecoverable (B2). Tombstones remain.
	prune: (before) => pruneWakes(c, before),
});

function beginAttemptRow(c: Db, id: number, now: number, expectGen?: number): number | undefined {
	if (expectGen !== undefined) {
		const max = (c.one("SELECT MAX(gen) AS g FROM steward_gens")?.g as number | null) ?? 0;
		if (max !== expectGen) return undefined;
	}
	const n = c.one(
		"UPDATE outbox SET attempts = attempts + 1, last_attempt_at = ? WHERE id = ? AND status = 'pending' RETURNING attempts",
		now,
		id,
	)?.attempts as number | undefined;
	if (n !== undefined && expectGen !== undefined)
		c.run("UPDATE outbox SET attempt_gen = ? WHERE id = ? AND status = 'pending'", expectGen, id);
	return n;
}

/** One outbox id settled by its own ledger row: expired, or a counting receipt by its gen's transfer cutoff (same predicate as steward-discharge). */
const SETTLED_SQL = `(
	EXISTS (SELECT 1 FROM steward_deliveries d WHERE d.outbox_id = $oid AND d.expired_at IS NOT NULL)
	OR EXISTS (
		SELECT 1 FROM steward_receipts r
		JOIN steward_deliveries d ON d.outbox_id = r.outbox_id
		LEFT JOIN steward_transfers t ON t.from_gen = d.gen
		WHERE r.outbox_id = $oid
			AND (t.from_gen IS NULL OR r.id <= t.receipt_hw OR (r.kind = 't3-run' AND r.recorded_at <= t.opened_at - 60000))
	)
)`;

/** A transfer_items row whose (from_gen, orig_outbox_id) was not split into multiple parts. */
const UNSPLIT_TRANSFER_SQL = (alias: string) =>
	`NOT EXISTS (SELECT 1 FROM transfer_items sib WHERE sib.from_gen = ${alias}.from_gen AND sib.orig_outbox_id = ${alias}.orig_outbox_id AND sib.item_id != ${alias}.item_id)`;

/** True when `startExpr` is settled itself or through any unsplit descendant transfer chain. */
const SETTLED_BY_HOP_SQL = (startExpr: string, cte: string) => `EXISTS (
	WITH RECURSIVE ${cte}(oid) AS (
		SELECT ${startExpr}
		UNION
		SELECT m.outbox_id FROM ${cte}
		JOIN transfer_items ti ON ti.root_outbox_id = ${cte}.oid OR ti.orig_outbox_id = ${cte}.oid
		JOIN outbox_members m ON m.delivery_id = ti.item_id
		WHERE ${UNSPLIT_TRANSFER_SQL("ti")}
	)
	SELECT 1 FROM ${cte} WHERE ${SETTLED_SQL.replaceAll("$oid", `${cte}.oid`)}
)`;

/** True when every part of a split (from_gen, orig_outbox_id = outbox.id) has a settled envelope. */
const SPLIT_PARTS_SETTLED_SQL = `EXISTS (
	SELECT 1 FROM transfer_items sg
	WHERE sg.orig_outbox_id = outbox.id
		AND NOT EXISTS (
			SELECT 1 FROM transfer_items part
			WHERE part.from_gen = sg.from_gen AND part.orig_outbox_id = outbox.id
				AND NOT EXISTS (
					SELECT 1 FROM outbox_members pm
					WHERE pm.delivery_id = part.item_id AND ${SETTLED_BY_HOP_SQL("pm.outbox_id", "phop")}
				)
		)
)`;

/** True when `outbox.id` is a transfer envelope every member of which is a transfer item whose root is settled or already pruned. */
const ENVELOPE_ROOTS_SETTLED_SQL = `(
	EXISTS (SELECT 1 FROM outbox_members em WHERE em.outbox_id = outbox.id)
	AND NOT EXISTS (
		SELECT 1 FROM outbox_members em
		LEFT JOIN transfer_items eti ON eti.item_id = em.delivery_id
		WHERE em.outbox_id = outbox.id
			AND (
				eti.item_id IS NULL
				OR (
					EXISTS (SELECT 1 FROM outbox ro WHERE ro.id = eti.root_outbox_id)
					AND NOT ${SETTLED_BY_HOP_SQL("eti.root_outbox_id", "rhop")}
				)
			)
	)
)`;

function pruneWakes(c: Db, before: number): number {
	// Steward-lane delivered prune only when discharged (or unrecoverable); unledgered never. Desk/cancelled as before.
	// Receipts go with their row (SQLite reuses ids). A claim-kept row keeps descendant proof envelopes too.
	// An open transfer keeps its roots: a new row that reused a root's id would hold the transfer open.
	return c.tx(() => {
		const n = c.run(
			`DELETE FROM outbox WHERE status IN ('delivered', 'cancelled') AND finished_at < ?
			 AND id NOT IN (
			   WITH RECURSIVE keep_hop(oid) AS (
			     SELECT m.outbox_id FROM outbox_members m
			     JOIN claims c ON c.delivery_id = m.delivery_id
			     JOIN items i ON i.id = c.item_id
			     WHERE i.state != 'resolved'
			     UNION
			     SELECT m.outbox_id FROM keep_hop
			     JOIN transfer_items ti ON ti.root_outbox_id = keep_hop.oid OR ti.orig_outbox_id = keep_hop.oid
			     JOIN outbox_members m ON m.delivery_id = ti.item_id
			   )
			   SELECT oid FROM keep_hop
			 )
			 AND id NOT IN (
			   SELECT ti.root_outbox_id FROM transfer_items ti
			   JOIN steward_transfers t ON t.from_gen = ti.from_gen WHERE t.closed_at IS NULL
			   UNION
			   SELECT m.outbox_id FROM transfer_items ti
			   JOIN steward_transfers t ON t.from_gen = ti.from_gen
			   JOIN outbox_members m ON m.delivery_id = ti.item_id
			   WHERE t.closed_at IS NULL
			 )
			 AND (
			   receiver IS NOT NULL
			   OR status = 'cancelled'
			   OR EXISTS (
			     SELECT 1 FROM steward_deliveries d WHERE d.outbox_id = outbox.id AND (
			       d.origin = 'unrecoverable'
			       OR ${SETTLED_BY_HOP_SQL("outbox.id", "hop")}
			       OR ${SPLIT_PARTS_SETTLED_SQL}
			       OR ${ENVELOPE_ROOTS_SETTLED_SQL}
			     )
			   )
			 )`,
			before,
		).changes;
		c.run("DELETE FROM steward_receipts WHERE outbox_id NOT IN (SELECT id FROM outbox)");
		return n;
	});
}
