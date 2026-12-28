/**
 * Split an oversized transfer payload whose wrapped replay would exceed the 24,000-byte replay bound (#219).
 * - Transfer digests (every member is an unsplit transfer_item) expand back to their underlying member roots.
 * - Ordinary multi-item digests (including folded single-block digests) parse their `composeWake` blocks and re-chunk
 *   them into bounded transfer parts; any single block that still exceeds the bound after preamble removal is split
 *   losslessly into UTF-8-safe bounded parts.
 */
import { TRANSFER_WRAP_RESERVE_BYTES } from "../decide/hold-digest-batch.ts";
import type { Store } from "../store/store.ts";
import type { OutboxRow } from "../store/store-wakes.ts";
import { type TransferHeaderInput, transferMessage } from "./steward-header.ts";
import { exceedsEncodedCap, TRANSFER_DIGEST_MAX_BYTES, type TransferItem } from "./steward-types.ts";

export const transferPartItemId = (origId: number, fromGen: number, part: number) =>
	`transfer:${origId}:g${fromGen}:${part}`;

export type SplitPart = { itemId: string; message: string };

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

/** Parse a `composeWake` digest message (1+ kept blocks) into its header and exact member blocks, validated against `row.members`. */
function parseDigestBlocks(row: OutboxRow): { head: string; blocks: string[] } | undefined {
	if (row.members.length < 2) return undefined;
	const memberIds = new Set(row.members.map((m) => m.deliveryId));
	for (const match of row.message.matchAll(FIRST_BLOCK_RE)) {
		const total = Number(match[1]);
		const firstId = match[2]?.trim();
		if (total < 1 || !firstId || !memberIds.has(firstId)) continue;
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

/** Step back 1 UTF-16 code unit when `end` would split a surrogate pair. */
function avoidSplitSurrogate(text: string, start: number, end: number): number {
	if (end <= start || end >= text.length) return end;
	const prev = text.charCodeAt(end - 1);
	const next = text.charCodeAt(end);
	return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? end - 1 : end;
}

/** Largest slice end in `[start, text.length]` satisfying `fits`, preferring a newline break in the second half. */
function maxFitEnd(text: string, start: number, fits: (slice: string) => boolean): number {
	let lo = start;
	let hi = text.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (fits(text.slice(start, mid))) lo = mid;
		else hi = mid - 1;
	}
	const end = avoidSplitSurrogate(text, start, lo);
	if (end < text.length && end > start) {
		const nl = text.lastIndexOf("\n", end - 1);
		if (nl >= start + Math.floor((end - start) / 2) && fits(text.slice(start, nl + 1))) return nl + 1;
	}
	return end;
}

function splitTextSlices(text: string, fits: (slice: string) => boolean): string[] | undefined {
	if (!text.length) return undefined;
	const slices: string[] = [];
	let start = 0;
	while (start < text.length) {
		const end = maxFitEnd(text, start, fits);
		if (end <= start) return undefined;
		slices.push(text.slice(start, end));
		start = end;
	}
	return slices;
}

type TextSplitOpts = {
	origId: number;
	header: TransferHeaderInput;
	fromGen: number;
	maxBytes?: number;
	startPart?: number;
};

/** Split an oversized single body/block into lossless UTF-8-safe transfer parts strictly within `maxBytes`. */
export function splitOversizedBody(o: TextSplitOpts & { body: string }): SplitPart[] | undefined {
	const maxBytes = o.maxBytes ?? TRANSFER_DIGEST_MAX_BYTES;
	const startPart = o.startPart ?? 1;
	const worstId = transferPartItemId(o.origId, o.fromGen, startPart + 99_999);
	const reserveCap = maxBytes > TRANSFER_WRAP_RESERVE_BYTES ? maxBytes - TRANSFER_WRAP_RESERVE_BYTES : maxBytes;
	const fitsCap = (cap: number) => (slice: string) =>
		!exceedsEncodedCap(transferMessage(o.header, slice), worstId, cap);
	const firstStep = avoidSplitSurrogate(o.body, 0, Math.min(2, o.body.length)) || Math.min(1, o.body.length);
	const cap = firstStep > 0 && fitsCap(reserveCap)(o.body.slice(0, firstStep)) ? reserveCap : maxBytes;
	const slices = splitTextSlices(o.body, fitsCap(cap));
	if (!slices?.length) return undefined;
	const parts = slices.map((slice, i) => ({
		itemId: transferPartItemId(o.origId, o.fromGen, startPart + i),
		message: transferMessage(o.header, slice),
	}));
	return parts.every((p) => !exceedsEncodedCap(p.message, p.itemId, maxBytes)) ? parts : undefined;
}

type ChunkEmitCtx = TextSplitOpts & {
	maxBytes: number;
	nextPart: number;
	wrap: (blocks: string[], withHead: boolean) => string;
};

function emitChunkParts(chunk: string[], ctx: ChunkEmitCtx): SplitPart[] | undefined {
	const itemId = transferPartItemId(ctx.origId, ctx.fromGen, ctx.nextPart);
	const withHead = ctx.wrap(chunk, true);
	if (!exceedsEncodedCap(withHead, itemId, ctx.maxBytes)) return [{ itemId, message: withHead }];
	const [only] = chunk;
	if (!only || chunk.length !== 1) return undefined;
	const withoutHead = ctx.wrap(chunk, false);
	if (!exceedsEncodedCap(withoutHead, itemId, ctx.maxBytes)) return [{ itemId, message: withoutHead }];
	return splitOversizedBody({
		body: only,
		origId: ctx.origId,
		header: ctx.header,
		fromGen: ctx.fromGen,
		maxBytes: ctx.maxBytes,
		startPart: ctx.nextPart,
	});
}

/**
 * Re-chunk an oversized ordinary multi-item digest (including folded single-block digests) into bounded transfer parts
 * under `maxBytes`. Multi-block chunks reserve `TRANSFER_WRAP_RESERVE_BYTES`; a single block drops the digest preamble
 * when needed, and splits losslessly if even the bare block exceeds `maxBytes` once wrapped.
 */
export function splitDigestChunks(o: TextSplitOpts & { orig: OutboxRow }): SplitPart[] | undefined {
	const parsed = parseDigestBlocks(o.orig);
	if (!parsed) return undefined;
	const maxBytes = o.maxBytes ?? TRANSFER_DIGEST_MAX_BYTES;
	const startPart = o.startPart ?? 1;
	const multiCap = maxBytes > TRANSFER_WRAP_RESERVE_BYTES ? maxBytes - TRANSFER_WRAP_RESERVE_BYTES : maxBytes;
	const worstId = transferPartItemId(o.origId, o.fromGen, startPart + Math.max(parsed.blocks.length, 99_999));
	const wrap = (blocks: string[], withHead: boolean) =>
		transferMessage(o.header, withHead ? [parsed.head, ...blocks].join("\n\n") : blocks.join("\n\n"));

	const chunks: string[][] = [];
	for (const block of parsed.blocks) {
		const open = chunks.at(-1);
		if (open && !exceedsEncodedCap(wrap([...open, block], true), worstId, multiCap)) open.push(block);
		else chunks.push([block]);
	}
	const parts: SplitPart[] = [];
	let nextPart = startPart;
	for (const chunk of chunks) {
		const emitted = emitChunkParts(chunk, { ...o, maxBytes, nextPart, wrap });
		if (!emitted?.length) return undefined;
		parts.push(...emitted);
		nextPart += emitted.length;
	}
	return parts.length && parts.every((p) => !exceedsEncodedCap(p.message, p.itemId, maxBytes)) ? parts : undefined;
}

/** Lowest part index `>= 1` not present in `existing` or already known by the outbox/held store. */
export function nextTransferPartIndex(
	store: Store,
	fromGen: number,
	origId: number,
	existing: readonly TransferItem[],
): number {
	const prefix = `transfer:${origId}:g${fromGen}:`;
	let next = 1;
	for (const item of existing) {
		if (!item.itemId.startsWith(prefix)) continue;
		const n = Number(item.itemId.slice(prefix.length));
		if (Number.isInteger(n) && n >= next) next = n + 1;
	}
	while (store.wakes.known(transferPartItemId(origId, fromGen, next))) next++;
	return next;
}
