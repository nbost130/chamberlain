/**
 * Remediate pre-existing oversized transfer items (held, pending, or dead-lettered) so replaying them on upgrade
 * still enforces the 24,000-byte encoded cap (#219).
 */
import type { Store } from "../store/store.ts";
import type { OutboxRow } from "../store/store-wakes.ts";
import { stripTransferHeader, type TransferHeaderInput, transferMessage } from "./steward-header.ts";
import {
	nextTransferPartIndex,
	type SplitPart,
	splitDigestChunks,
	splitOversizedBody,
	transferMemberRoots,
	transferPartItemId,
} from "./steward-transfer-split.ts";
import { exceedsEncodedCap, type TransferItem } from "./steward-types.ts";

export type ExistingOversized = { kind: "held" | "outbox"; item: TransferItem; message: string };

export type TransferRootInfo = {
	rootOutboxId: number;
	rootDeliveryId: string;
	payload: OutboxRow;
	stripHeader: boolean;
};

export type RemediateDeps = {
	fromGen: number;
	origOutboxId: number;
	adoption?: boolean;
	fromThread?: string;
	now: number;
	rootOf: (orig: OutboxRow) => TransferRootInfo;
	writeParts: (rootOutboxId: number, parts: readonly SplitPart[]) => string | undefined;
	holdMemberRoots: (roots: readonly number[]) => string | undefined;
};

const headerFor = (d: RemediateDeps, rootDeliveryId: string, createdAt: number): TransferHeaderInput => ({
	rootId: rootDeliveryId,
	fromGen: d.fromGen,
	fromThread: d.fromThread,
	createdAt,
	adoption: d.adoption ?? d.fromGen === 0,
});

/** If an existing transfer item has not been delivered/cancelled and exceeds the 24KB encoded cap, return its payload. */
export function findOversizedExisting(store: Store, existing: readonly TransferItem[]): ExistingOversized[] {
	const out: ExistingOversized[] = [];
	const heldMap = new Map(store.wakes.held(null).map((h) => [h.deliveryId, h]));
	for (const item of existing) {
		const held = heldMap.get(item.itemId);
		if (held) {
			if (exceedsEncodedCap(held.message, held.deliveryId)) out.push({ kind: "held", item, message: held.message });
			continue;
		}
		const row = store.wakes.find(item.itemId);
		if (
			row &&
			(row.status === "pending" || row.status === "dead_letter") &&
			row.deliveryId === item.itemId &&
			exceedsEncodedCap(row.message, row.deliveryId)
		) {
			out.push({ kind: "outbox", item, message: row.message });
		}
	}
	return out;
}

function retireExisting(store: Store, hit: ExistingOversized, now: number): void {
	if (hit.kind === "outbox") store.wakes.cancel(hit.item.itemId, now);
	store.steward.dropTransferItem(hit.item.itemId);
}

/** Split an oversized payload into bounded transfer parts: digest blocks first, then lossless text fallback. */
export function splitOversizedParts(
	payload: OutboxRow,
	body: string,
	o: { origId: number; header: TransferHeaderInput; fromGen: number; startPart?: number },
): SplitPart[] | undefined {
	return splitDigestChunks({ ...o, orig: payload }) ?? splitOversizedBody({ ...o, body });
}

function remediateSingle(store: Store, d: RemediateDeps, hit: ExistingOversized): string | undefined {
	const orig = store.wakes.byId(d.origOutboxId);
	if (!orig) return hit.item.itemId;
	const { rootOutboxId, rootDeliveryId, payload, stripHeader } = d.rootOf(orig);
	const header = headerFor(d, rootDeliveryId, payload.createdAt);
	const body = stripHeader ? stripTransferHeader(payload.message) : payload.message;
	const startPart = nextTransferPartIndex(store, d.fromGen, d.origOutboxId, [hit.item]);
	const singleId =
		hit.kind === "held"
			? `transfer:${d.origOutboxId}:g${d.fromGen}`
			: transferPartItemId(d.origOutboxId, d.fromGen, startPart);
	const singleMsg = transferMessage(header, body);
	if (!exceedsEncodedCap(singleMsg, singleId)) {
		return store.tx(() => {
			retireExisting(store, hit, d.now);
			return d.writeParts(rootOutboxId, [{ itemId: singleId, message: singleMsg }]);
		});
	}
	const memberRoots = transferMemberRoots(store, payload);
	const parts = memberRoots
		? undefined
		: splitOversizedParts(payload, body, { origId: d.origOutboxId, header, fromGen: d.fromGen, startPart });
	if (!memberRoots && !parts?.length) return hit.item.itemId;
	return store.tx(() => {
		retireExisting(store, hit, d.now);
		return memberRoots ? d.holdMemberRoots(memberRoots) : d.writeParts(rootOutboxId, parts ?? []);
	});
}

function remediateParts(
	store: Store,
	d: RemediateDeps,
	existing: readonly TransferItem[],
	oversized: readonly ExistingOversized[],
): string | undefined {
	const orig = store.wakes.byId(d.origOutboxId);
	const info = orig ? d.rootOf(orig) : undefined;
	const header = headerFor(d, info?.rootDeliveryId ?? String(d.origOutboxId), info?.payload.createdAt ?? d.now);
	let nextPart = nextTransferPartIndex(store, d.fromGen, d.origOutboxId, existing);
	return store.tx(() => {
		for (const hit of oversized) {
			const parts = splitOversizedBody({
				body: stripTransferHeader(hit.message),
				origId: d.origOutboxId,
				header,
				fromGen: d.fromGen,
				startPart: nextPart,
			});
			if (!parts?.length) continue;
			retireExisting(store, hit, d.now);
			d.writeParts(hit.item.rootOutboxId, parts);
			nextPart += parts.length;
		}
		return store.steward.transferItemsForOrig(d.fromGen, d.origOutboxId)[0]?.itemId;
	});
}

/** Replace any pre-existing unsent oversized transfer item(s) for `(fromGen, origOutboxId)` with bounded parts. */
export function remediateOversizedExisting(
	store: Store,
	d: RemediateDeps,
	existing: readonly TransferItem[],
	oversized: readonly ExistingOversized[],
): string | undefined {
	if (existing.length === 1 && oversized[0]) return remediateSingle(store, d, oversized[0]);
	return remediateParts(store, d, existing, oversized);
}
