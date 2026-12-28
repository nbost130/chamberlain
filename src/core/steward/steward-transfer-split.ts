/**
 * Split a pre-existing multi-item digest whose wrapped transfer would exceed the 24,000-byte replay bound (#219).
 * - Transfer digests (every member is an unsplit transfer_item) expand back to their underlying member roots.
 * - Ordinary multi-item digests parse their `composeWake` blocks and re-chunk them into bounded transfer parts.
 */
import { TRANSFER_WRAP_RESERVE_BYTES } from "../decide/hold-digest-batch.ts";
import type { Store } from "../store/store.ts";
import type { OutboxRow } from "../store/store-wakes.ts";
import { type TransferHeaderInput, transferMessage } from "./steward-header.ts";
import { exceedsEncodedCap, TRANSFER_DIGEST_MAX_BYTES } from "./steward-types.ts";

const transferPartItemId = (origId: number, fromGen: number, part: number) => `transfer:${origId}:g${fromGen}:${part}`;

/**
 * When `row` is a multi-item transfer digest whose members are all unsplit transfer items, return their unique
 * `rootOutboxId`s in member order so each member can be re-transferred cleanly under the replay bound.
 */
export function transferMemberRoots(store: Store, row: OutboxRow): number[] | undefined {
	if (row.members.length < 2) return undefined;
	const roots: number[] = [];
	const seen = new Set<number>();
	for (const m of row.members) {
		const ti = store.steward.transferItem(m.deliveryId);
		if (!ti) return undefined;
		if (store.steward.transferItemsForOrig(ti.fromGen, ti.origOutboxId).length > 1) return undefined;
		if (!seen.has(ti.rootOutboxId)) {
			seen.add(ti.rootOutboxId);
			roots.push(ti.rootOutboxId);
		}
	}
	return roots.length ? roots : undefined;
}

const FIRST_BLOCK_RE = /\n\n=== item 1 of (\d+) · deliveryId: ([^·\n]+) · /g;

function findMemberBlock(message: string, prefix: string, memberIds: ReadonlySet<string>, from: number): number {
	let pos = from;
	while (pos < message.length) {
		const hit = message.indexOf(prefix, pos);
		if (hit === -1) return -1;
		const idStart = hit + prefix.length;
		const idEnd = message.indexOf(" · ", idStart);
		if (idEnd === -1) return -1;
		if (memberIds.has(message.slice(idStart, idEnd).trim())) return hit;
		pos = idStart;
	}
	return -1;
}

/** Parse a `composeWake` digest message into its header and exact member blocks, validated against `row.members`. */
function parseDigestBlocks(row: OutboxRow): { head: string; blocks: string[] } | undefined {
	if (row.members.length < 2) return undefined;
	const memberIds = new Set(row.members.map((m) => m.deliveryId));
	for (const match of row.message.matchAll(FIRST_BLOCK_RE)) {
		const total = Number(match[1]);
		const firstId = match[2]?.trim();
		if (total < 2 || !firstId || !memberIds.has(firstId)) continue;
		let prev = match.index + 2;
		const starts = [prev];
		let ok = true;
		for (let k = 2; k <= total; k++) {
			const hit = findMemberBlock(row.message, `\n\n=== item ${k} of ${total} · deliveryId: `, memberIds, prev);
			if (hit === -1) {
				ok = false;
				break;
			}
			prev = hit + 2;
			starts.push(prev);
		}
		if (!ok) continue;
		const head = row.message.slice(0, match.index);
		const blocks = starts.map((start, i) => {
			const nextStart = starts[i + 1];
			return row.message.slice(start, nextStart !== undefined ? nextStart - 2 : row.message.length);
		});
		return { head, blocks };
	}
	return undefined;
}

/**
 * Re-chunk an oversized ordinary multi-item digest into bounded transfer parts under `maxBytes`.
 * Multi-block chunks reserve `TRANSFER_WRAP_RESERVE_BYTES`; a single block drops the digest preamble only if needed to fit.
 */
export function splitDigestChunks(o: {
	orig: OutboxRow;
	origId: number;
	header: TransferHeaderInput;
	fromGen: number;
	maxBytes?: number;
}): { itemId: string; message: string }[] | undefined {
	const parsed = parseDigestBlocks(o.orig);
	if (!parsed) return undefined;
	const maxBytes = o.maxBytes ?? TRANSFER_DIGEST_MAX_BYTES;
	const multiCap = maxBytes - TRANSFER_WRAP_RESERVE_BYTES;
	const worstId = transferPartItemId(o.origId, o.fromGen, parsed.blocks.length);
	const wrap = (blocks: string[], withHead: boolean) =>
		transferMessage(o.header, withHead ? [parsed.head, ...blocks].join("\n\n") : blocks.join("\n\n"));

	const chunks: string[][] = [];
	for (const block of parsed.blocks) {
		const open = chunks.at(-1);
		if (open && !exceedsEncodedCap(wrap([...open, block], true), worstId, multiCap)) open.push(block);
		else chunks.push([block]);
	}
	if (chunks.length < 2) return undefined;
	return chunks.map((chunk, i) => {
		const itemId = transferPartItemId(o.origId, o.fromGen, i + 1);
		const withHead = wrap(chunk, true);
		if (chunk.length === 1 && exceedsEncodedCap(withHead, itemId, maxBytes)) {
			const withoutHead = wrap(chunk, false);
			if (!exceedsEncodedCap(withoutHead, itemId, maxBytes)) return { itemId, message: withoutHead };
		}
		return { itemId, message: withHead };
	});
}
