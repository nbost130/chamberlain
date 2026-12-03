/** The fresh wake commands (store-fresh.ts): insert-only rows, and the news claim every held-wakes read honours. */
import { type Db, json, parse, type Row, required } from "./sqlite-db.ts";
import { CLAIMED_SQL, type Claims, insertRow, toHeld, toOutboxRow } from "./sqlite-wakes.ts";
import type { FreshStore, WakeCommand } from "./store-fresh.ts";
import type { Composed, OutboxRow, RightsStamp } from "./store-wakes.ts";

const toCommand = (r: Row): WakeCommand => ({
	commandId: r.command_id as string,
	deliveryId: r.delivery_id as string,
	seq: r.seq as number,
	threadId: r.thread_id as string,
	gen: r.gen as number,
	text: r.text as string,
	newsIds: parse<string[]>(r.news_ids) ?? [],
	...(r.news_row ? { news: parse<Composed>(r.news_row) as Composed } : {}),
	...(r.stamp ? { stamp: parse<RightsStamp>(r.stamp) as RightsStamp } : {}),
	createdAt: r.created_at as number,
	...(r.outcome
		? {
				result: {
					outcome: r.outcome as "landed" | "rejected",
					at: r.result_at as number,
					...(r.result_seen != null ? { lastAttemptAt: r.result_seen as number } : {}),
				},
			}
		: {}),
});

const SELECT = `SELECT c.*, r.outcome AS outcome, r.at AS result_at, r.last_attempt_at AS result_seen FROM wake_command c
	LEFT JOIN wake_command_result r ON r.command_id = c.command_id`;

/** Commands whose wake ended before `?` with every command of the wake resolved. */
const PRUNABLE = `SELECT c.command_id AS id, c.delivery_id AS delivery_id FROM wake_command c
	LEFT JOIN outbox o ON o.delivery_id = c.delivery_id
	WHERE (o.id IS NULL OR (o.status IN ('delivered', 'cancelled') AND o.finished_at < ?))
	AND NOT EXISTS (
		SELECT 1 FROM wake_command u LEFT JOIN wake_command_result ur ON ur.command_id = u.command_id
		WHERE u.delivery_id = c.delivery_id AND ur.command_id IS NULL
	)`;

function mint(c: Db, claims: Claims, cmd: Omit<WakeCommand, "result">): void {
	c.tx(() => {
		claims.active = true;
		for (const id of cmd.newsIds) {
			const free = c.one(
				`SELECT 1 AS x FROM held_wakes WHERE delivery_id = ? AND parked IS NULL AND delivery_id NOT IN (${CLAIMED_SQL})`,
				id,
			);
			if (!free) throw Error(`news ${id} is not held, or another command claims it`);
		}
		c.run(
			"INSERT INTO wake_command (command_id, delivery_id, seq, thread_id, gen, text, news_ids, news_row, stamp, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			cmd.commandId,
			cmd.deliveryId,
			cmd.seq,
			cmd.threadId,
			cmd.gen,
			cmd.text,
			JSON.stringify(cmd.newsIds),
			json(cmd.news),
			json(cmd.stamp),
			cmd.createdAt,
		);
	});
}

function bindNews(c: Db, cmd: WakeCommand, now: number): OutboxRow | undefined {
	return c.tx(() => {
		if (!cmd.news) return undefined;
		// Read past the claim: these items are this command's own.
		const items = c
			.all("SELECT * FROM held_wakes WHERE parked IS NULL ORDER BY seq")
			.filter((r) => cmd.newsIds.includes(r.delivery_id as string))
			.map(toHeld);
		if (items.length !== cmd.newsIds.length) throw Error(`the news of command ${cmd.commandId} is no longer held`);
		const id = insertRow(c, { ...cmd.news, queuedAt: now }, items);
		for (const m of items) c.run("DELETE FROM held_wakes WHERE delivery_id = ?", m.deliveryId);
		c.run("UPDATE outbox SET status = 'delivered', finished_at = ? WHERE id = ?", now, id);
		return toOutboxRow(c, required(c.one("SELECT * FROM outbox WHERE id = ?", id), `outbox row ${id}`));
	});
}

function prune(c: Db, before: number): number {
	return c.tx(() => {
		const rows = c.all(PRUNABLE, before);
		const ids = rows.map((r) => r.id as string);
		const gone = new Set(rows.map((r) => r.delivery_id as string));
		for (const id of ids) {
			c.run("DELETE FROM wake_command_result WHERE command_id = ?", id);
			c.run("DELETE FROM wake_command WHERE command_id = ?", id);
		}
		for (const id of gone) c.run("DELETE FROM wake_command_left WHERE delivery_id = ?", id);
		return ids.length;
	});
}

export const makeFresh = (c: Db, claims: Claims): FreshStore => ({
	commands: (deliveryId) => c.all(`${SELECT} WHERE c.delivery_id = ? ORDER BY c.seq`, deliveryId).map(toCommand),
	unresolved: () => c.all(`${SELECT} WHERE r.command_id IS NULL ORDER BY c.created_at, c.seq`).map(toCommand),
	mint: (cmd) => mint(c, claims, cmd),
	record: (commandId, outcome, at, lastAttemptAt) =>
		c.run(
			"INSERT OR IGNORE INTO wake_command_result (command_id, outcome, at, last_attempt_at) VALUES (?, ?, ?, ?)",
			commandId,
			outcome,
			at,
			lastAttemptAt ?? null,
		).changes === 1,
	claimNews: () => {
		claims.active = true;
	},
	leave: (deliveryId, at) => {
		c.run("INSERT OR IGNORE INTO wake_command_left (delivery_id, at) VALUES (?, ?)", deliveryId, at);
	},
	left: (deliveryId) => c.one("SELECT 1 AS x FROM wake_command_left WHERE delivery_id = ?", deliveryId) !== undefined,
	bindNews: (cmd, now) => bindNews(c, cmd, now),
	prune: (before) => prune(c, before),
});
