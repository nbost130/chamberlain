/**
 * Transfer pass: for each open transfer, create idempotent transfer items for unseen Steward deliveries,
 * hold them (kind=transfer, no thread → never folded), and compose in size-capped batches (V2-M1).
 * A single frozen payload that alone exceeds the encoded cap is never sent: it is dead-lettered with an alarm (R2).
 */
import { crashPoint } from "../crash.ts";
import { composeWake, memberHash } from "../decide/hold.ts";
import { composeDigestBatch, TRANSFER_WRAP_RESERVE_BYTES } from "../decide/hold-digest-batch.ts";
import type { Store } from "../store/store.ts";
import type { HeldItem, OutboxRow, RightsStamp } from "../store/store-wakes.ts";
import { isDischarged } from "./steward-discharge.ts";
import { stripTransferHeader, type TransferHeaderInput, transferMessage } from "./steward-header.ts";
import {
	findOversizedExisting,
	remediateOversizedExisting,
	splitOversizedParts,
	type TransferRootInfo,
} from "./steward-transfer-remediate.ts";
import { DEFAULT_TRANSFER_MAX_AGE_MS, expireTransferSet, transferSet } from "./steward-transfer-set.ts";
import { type SplitPart, transferMemberRoots } from "./steward-transfer-split.ts";
import {
	exceedsEncodedCap,
	type StewardTransfer,
	TRANSFER_DIGEST_MAX_BYTES,
	TRANSFER_DIGEST_MAX_ITEMS,
} from "./steward-types.ts";

export const transferItemId = (origId: number, fromGen: number) => `transfer:${origId}:g${fromGen}`;

/** Pointer-class stamp so transfer items wait on current decision rights. */
const pointerStamp = (): RightsStamp[] => [{ hash: "" }];

type HoldTransferOpts = { fromGen: number; origOutboxId: number; adoption?: boolean; fromThread?: string };

function rootOf(store: Store, orig: OutboxRow): TransferRootInfo {
	// Preserve the original root across re-transfers so a descendant receipt closes ancestors (M1 / J2 / J3),
	// and re-wrap the root payload once rather than stacking headers across repeated switches.
	// A split part carries only a subset of its original digest: keep its own body (stripped of its prior
	// transfer header) and track its own outbox id as root so partial receipts never discharge sibling parts.
	const prior = store.steward.transferItem(orig.deliveryId);
	if (prior) {
		const root = store.wakes.byId(prior.rootOutboxId);
		const rootDeliveryId = root?.deliveryId ?? String(prior.rootOutboxId);
		if (store.steward.transferItemsForOrig(prior.fromGen, prior.origOutboxId).length > 1)
			return { rootOutboxId: orig.id, rootDeliveryId, payload: orig, stripHeader: true };
		const payload = root ?? orig;
		const stripHeader = store.steward.transferItem(payload.deliveryId) !== undefined;
		return { rootOutboxId: prior.rootOutboxId, rootDeliveryId, payload, stripHeader };
	}
	return { rootOutboxId: orig.id, rootDeliveryId: orig.deliveryId, payload: orig, stripHeader: false };
}

function writeTransferParts(
	store: Store,
	meta: { fromGen: number; origOutboxId: number; rootOutboxId: number },
	parts: readonly SplitPart[],
	now: number,
): string | undefined {
	const first = parts[0];
	if (!first) return undefined;
	return store.tx(() => {
		for (const part of parts) {
			store.steward.insertTransferItem({
				itemId: part.itemId,
				fromGen: meta.fromGen,
				origOutboxId: meta.origOutboxId,
				rootOutboxId: meta.rootOutboxId,
			});
			crashPoint("transfer-item-held");
			if (!store.wakes.known(part.itemId)) {
				store.wakes.hold({
					deliveryId: part.itemId,
					message: part.message,
					queuedAt: now,
					kind: "transfer",
					rights: pointerStamp(),
				});
			}
		}
		return first.itemId;
	});
}

function holdMemberRoots(store: Store, o: HoldTransferOpts, roots: readonly number[], now: number): string | undefined {
	let first: string | undefined;
	for (const memberRootId of roots) {
		if (memberRootId === o.origOutboxId || isDischarged(store, memberRootId)) continue;
		const heldId = holdTransferItem(store, { ...o, origOutboxId: memberRootId }, now);
		first ??= heldId;
	}
	return first;
}

/** Create transfer item(s) + hold them, in one transaction. Splits oversized payloads under the 24KB bound. Idempotent. */
export function holdTransferItem(store: Store, o: HoldTransferOpts, now = Date.now()): string | undefined {
	const existing = store.steward.transferItemsForOrig(o.fromGen, o.origOutboxId);
	if (existing.length) {
		const oversized = findOversizedExisting(store, existing);
		if (!oversized.length) return existing[0]?.itemId;
		return remediateOversizedExisting(
			store,
			{
				...o,
				now,
				rootOf: (orig) => rootOf(store, orig),
				writeParts: (rootOutboxId, parts) =>
					writeTransferParts(store, { fromGen: o.fromGen, origOutboxId: o.origOutboxId, rootOutboxId }, parts, now),
				holdMemberRoots: (roots) => holdMemberRoots(store, o, roots, now),
			},
			existing,
			oversized,
		);
	}
	const orig = store.wakes.byId(o.origOutboxId);
	if (!orig) return undefined;
	const { rootOutboxId, rootDeliveryId, payload, stripHeader } = rootOf(store, orig);
	const header: TransferHeaderInput = {
		rootId: rootDeliveryId,
		fromGen: o.fromGen,
		fromThread: o.fromThread,
		createdAt: payload.createdAt,
		adoption: o.adoption ?? o.fromGen === 0,
	};
	const itemId = transferItemId(o.origOutboxId, o.fromGen);
	const body = stripHeader ? stripTransferHeader(payload.message) : payload.message;
	const message = transferMessage(header, body);
	if (exceedsEncodedCap(message, itemId)) {
		const memberRoots = transferMemberRoots(store, payload);
		if (memberRoots) return holdMemberRoots(store, o, memberRoots, now);
		const parts = splitOversizedParts(payload, body, { origId: o.origOutboxId, header, fromGen: o.fromGen });
		if (parts?.length)
			return writeTransferParts(store, { fromGen: o.fromGen, origOutboxId: o.origOutboxId, rootOutboxId }, parts, now);
	}
	return writeTransferParts(
		store,
		{ fromGen: o.fromGen, origOutboxId: o.origOutboxId, rootOutboxId },
		[{ itemId, message }],
		now,
	);
}

/**
 * Compose held transfer items into one digest, capping count and UTF-8 encoded size of the
 * final send message (composeWake body + delivery-id trailer). Multi-item transfer digests leave
 * TRANSFER_WRAP_RESERVE_BYTES under the bound so a subsequent Steward switch before acknowledgment
 * can still wrap the digest within the replay cap; a solo item uses the full cap (matching
 * isOversizedTransfer) so nothing that fits alone is left held. An item that alone exceeds the
 * byte cap is never admitted (R2); callers dead-letter it. Overflow that would break the bound stays held.
 */
export function composeTransferBatch(
	held: HeldItem[],
	now: number,
	maxItems = TRANSFER_DIGEST_MAX_ITEMS,
	maxBytes = TRANSFER_DIGEST_MAX_BYTES,
): ReturnType<typeof composeWake> | undefined {
	const transfers = held.filter((h) => h.kind === "transfer").sort((a, b) => a.queuedAt - b.queuedAt);
	if (!transfers.length) return undefined;
	const batch: HeldItem[] = [];
	for (const item of transfers) {
		const next = [...batch, item];
		const trial = composeWake(next, now);
		const cap = next.length > 1 ? maxBytes - TRANSFER_WRAP_RESERVE_BYTES : maxBytes;
		if (exceedsEncodedCap(trial.message, trial.deliveryId, cap) || next.length > maxItems) {
			if (batch.length === 0) continue; // refuse oversized solo — never send
			break;
		}
		batch.push(item);
	}
	return batch.length ? composeWake(batch, now) : undefined;
}

/** Pure: false when only unbatchable (oversized) items remain: wait, never compose an empty digest. */
export function batchable(transfers: HeldItem[], others: HeldItem[], now: number): boolean {
	if (transfers.length && others.length) return true;
	return Boolean(transfers.length ? composeTransferBatch(transfers, now) : composeDigestBatch(others, now));
}

export { deadLetterOversizedDigests, deadLetterOversizedTransfers } from "./steward-oversized-dead-letter.ts";

/** Seal when MAX(gen) ≠ F and no pending row has attempt_gen = F. */
function trySeal(store: Store, t: StewardTransfer, now = Date.now()): boolean {
	if (t.sealedAt !== undefined) return true;
	if (store.steward.maxGen() === t.fromGen) return false;
	if (store.steward.pendingWithAttemptGen(t.fromGen).length) return false;
	store.tx(() => store.steward.sealTransfer(t.fromGen, now));
	return true;
}

/** Close when sealed and every root in the set is discharged. */
function tryClose(store: Store, t: StewardTransfer, now = Date.now()): boolean {
	if (t.closedAt !== undefined) return true;
	const sealed = trySeal(store, t, now);
	if (!sealed) return false;
	const items = store.steward.itemsOfTransfer(t.fromGen);
	const roots = new Set(items.map((i) => i.rootOutboxId));
	for (const r of transferSet(store, t.fromGen)) roots.add(r.id);
	for (const root of roots) {
		if (!isDischarged(store, root)) return false;
	}
	store.tx(() => store.steward.closeTransfer(t.fromGen, now));
	return true;
}

function holdMissingItems(store: Store, t: StewardTransfer, now: number): number {
	const fromThread = t.fromGen >= 1 ? store.steward.gen(t.fromGen)?.thread : undefined;
	let n = 0;
	for (const orig of transferSet(store, t.fromGen)) {
		const id = holdTransferItem(
			store,
			{
				fromGen: t.fromGen,
				origOutboxId: orig.id,
				adoption: t.fromGen === 0,
				...(fromThread ? { fromThread } : {}),
			},
			now,
		);
		if (id) n++;
	}
	return n;
}

/** Whether a held or composed transfer item replays a root that is discharged now. */
function replaysDischarged(store: Store, deliveryId: string): boolean {
	const item = store.steward.transferItem(deliveryId);
	return item !== undefined && isDischarged(store, item.rootOutboxId);
}

/** Whether a composed row not yet attempted carries nothing but replays of discharged roots. An attempted one is never judged: it may be in flight. */
const carriesOnlyDischarged = (store: Store, r: OutboxRow): boolean =>
	r.attempts === 0 &&
	r.members.length > 0 &&
	r.members.every((m) => m.kind === "transfer" && replaysDischarged(store, m.deliveryId));

/**
 * The relay's last look before a row's first attempt, in the transaction that counts it: a replay settled since it was composed (it waited for a
 * preflight, or for an earlier row) is cancelled instead of sent. True when it was.
 */
export function cancelSettledReplay(store: Store, rowId: number, now: number): boolean {
	const row = store.wakes.byId(rowId);
	if (row?.status !== "pending" || !carriesOnlyDischarged(store, row)) return false;
	store.wakes.cancel(row.deliveryId, now);
	return true;
}

/**
 * Transfer items whose root is discharged now (its receipt was found after the item was made, or it expired) are given up, so a wake the
 * retired Steward handled before the switch, or one too old to act on, is never replayed to the new one:
 * - held items are composed into one row and cancelled in a single transaction, so each keeps a permanent tombstone;
 * - a composed transfer row not yet attempted, every member of which replays a discharged root, is cancelled. The relay attempts only a
 *   pending row, so a cancel that lands first means no POST; one that loses the race to an attempt already begun changes nothing.
 */
function dropDischargedTransfers(store: Store, now = Date.now(), held = store.wakes.held(null)): string[] {
	const gone = held
		.filter((h) => h.kind === "transfer" && replaysDischarged(store, h.deliveryId))
		.map((h) => h.deliveryId);
	const rows = store.wakes.rows("pending", null).filter((r) => carriesOnlyDischarged(store, r));
	if (!gone.length && !rows.length) return [];
	store.tx(() => {
		for (const r of rows) store.wakes.cancel(r.deliveryId, now);
		if (!gone.length) return;
		const row = store.wakes.compose(
			now,
			() => ({
				deliveryId: `transfer-discharged:${memberHash(gone)}`,
				message: `Transfer items given up: the retired Steward handled their wakes before the switch, or they expired (${gone.join(", ")}).`,
				folded: 0,
				members: gone,
				kind: "transfer",
			}),
			null,
		);
		if (row) store.wakes.cancel(row.deliveryId, now);
	});
	return [...gone, ...rows.flatMap((r) => r.members.map((m) => m.deliveryId))];
}

/**
 * Before the relay composes: give up the settled replays at the head of the held transfers, until the next batch carries only wakes still owed.
 * It judges one batch at a time, not the backlog, which can be long and is the transfer pass's to clean.
 */
export function dropSettledAhead(store: Store, now: number): void {
	for (;;) {
		const held = store.wakes.held(null);
		const next = composeTransferBatch(held, now)?.members ?? [];
		const batch = held.filter((h) => next.includes(h.deliveryId));
		if (!batch.length || !dropDischargedTransfers(store, now, batch).length) return;
	}
}

/**
 * One transfer pass: expire what landed more than `maxAgeMs` before its switch, drop held items already discharged, create missing items for
 * every open transfer, then try seal/close. The cutoff counts from the switch, not from now: a wake that was recent then is still owed
 * however long the daemon was down or the replay waited.
 */
export function transferPass(
	store: Store,
	now = Date.now(),
	maxAgeMs = DEFAULT_TRANSFER_MAX_AGE_MS,
): { held: number; sealed: number; closed: number; dropped: number; expired: number } {
	let expired = 0;
	for (const t of store.steward.openTransfers())
		expired += expireTransferSet(store, t.fromGen, t.openedAt - maxAgeMs, now).length;
	const dropped = dropDischargedTransfers(store, now).length;
	let held = 0;
	let sealed = 0;
	let closed = 0;
	for (const t of store.steward.openTransfers()) {
		held += holdMissingItems(store, t, now);
		const fresh = store.steward.transfer(t.fromGen);
		if (fresh && trySeal(store, fresh, now)) sealed++;
		const after = store.steward.transfer(t.fromGen);
		if (after && tryClose(store, after, now)) closed++;
	}
	return { held, sealed, closed, dropped, expired };
}
