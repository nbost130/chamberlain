/**
 * The fresh-context wake commands (#151, migration 22): the types and the store. A fresh wake is sent as ONE immutable command: T3 de-duplicates
 * by command id, so sending the identical command again IS the receipt lookup (it replays when it landed, answers "previously rejected" when it
 * never will, and is delivered now when it never reached T3). Both tables are insert-only, and everything a send is made of is frozen at mint.
 */
import type { Composed, OutboxRow, RightsStamp } from "./store-wakes.ts";

/** What T3 proved about a command: it is in the thread (`landed`, new or replayed), or it was rejected and never will be (`rejected`). */
type CommandOutcome = "landed" | "rejected";

/** One command, frozen when it is minted. `result` is absent while it is unresolved. */
export type WakeCommand = {
	/** The key of the command: `<delivery id>#<seq>`. T3's own command and message ids are derived from its seed (deliver.ts `commandSeed`), never stored. */
	commandId: string;
	deliveryId: string;
	/** 1, 2, ...: a new command exists only after the one before it was proven rejected. */
	seq: number;
	/** The thread it is sent to, for good: T3 refuses the same command id for another thread. */
	threadId: string;
	/** The Steward generation it was composed for: the ledger records it when it lands, even after a switch. */
	gen: number;
	/** The whole text: the wake, the news, the full rights and the pointer, rendered as the thread receives it. Never rebuilt: T3 ignores the text of a replay. */
	text: string;
	/** The held news items it carries, claimed by it until it is proven rejected. */
	newsIds: string[];
	/** The digest those items were composed into, bound delivered exactly as composed when the command lands. */
	news?: Composed;
	/** The full-rights stamp whose block rode in the text: the rights record is written from it when the command lands. */
	stamp?: RightsStamp;
	createdAt: number;
	result?: { outcome: CommandOutcome; at: number; lastAttemptAt?: number };
};

export interface FreshStore {
	/** Every command of a wake, by sequence number. */
	commands(deliveryId: string): WakeCommand[];
	/** Every command with no result, oldest first (whatever its wake's status: a cancelled wake's news stays claimed). */
	unresolved(): WakeCommand[];
	/**
	 * Inserts a command and so claims its news, in the caller's transaction. Throws (nothing written) when the wake already has that sequence number, or when
	 * a news id is not held now or is claimed by an unresolved command.
	 */
	mint(c: Omit<WakeCommand, "result">): void;
	/**
	 * Records what T3 proved, with the wake's `lastAttemptAt` at that moment. False (nothing written) when the command already has a result: a result is
	 * never changed.
	 */
	record(commandId: string, outcome: CommandOutcome, at: number, lastAttemptAt?: number): boolean;
	/** From now on this connection's reads of the held news leave a claimed item out. Called once, by the relay that runs the lane; no other reader composes news. */
	claimNews(): void;
	/** Reserves the items of this webhook attempt before sending, in the attempt transaction. */
	claimWebhook(deliveryId: string, items: string[], at: number): void;
	/** Releases this attempt's claims after proof it sent nothing or while binding its accepted items. */
	releaseWebhook(deliveryId: string, items: string[]): void;
	/** Webhook claims waiting for a confirmed outcome, including across a restart. `at` is the attempt's: the items of one attempt share it. */
	webhookClaims(): { item: string; wake: string; at: number }[];
	/** Binds a landed command's news, exactly its `newsIds`, as one delivered row, in the caller's transaction. Throws when an item is not held. */
	bindNews(c: WakeCommand, now: number): OutboxRow | undefined;
	/** Records that the wake left the lane for the webhook: it is never given another command. Written BEFORE the webhook attempt is counted. */
	leave(deliveryId: string, at: number): void;
	/** Whether the wake left the lane. */
	left(deliveryId: string): boolean;
	/** Deletes the commands of wakes that ended before `before` (delivered or cancelled with every command resolved) and their results. */
	prune(before: number): number;
}
