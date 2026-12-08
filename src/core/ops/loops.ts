/**
 * Steward open loops: durable working memory in the `items` table (`source = "loop"`, `mode = "silenced"`), so fresh-context
 * wakes read live state without rewriting a markdown file or adding a schema migration.
 *
 * Canonical keys encode the loop's kind and (for PR loops) its reconcilable PR ref:
 *   pr:<owner/repo#n>       PR fix-round tracker (auto-closes when the PR merges or closes)
 *   rollup:<owner/repo#n>   PR gathered for the next rollup (auto-closes when the PR merges or closes)
 *   followup:<slug>         promised follow-up (closed explicitly, never auto-closed)
 */

import { looksSecret } from "../obs/scrub.ts";
import type { Item, Store } from "../store/store.ts";
import { REF_SHAPES } from "./afk-held.ts";

export const LOOPS = "loop";
/** State key recording that the Steward finished migrating (or acknowledged empty) the legacy steward-open-loops.md file. */
const LOOPS_CUTOVER_KEY = "steward-loops-cutover";

type LoopKind = "pr" | "rollup" | "followup";
type ParsedLoopKey = { kind: LoopKind; key: string; pr?: string };

type Loop = {
	owner: string;
	summary: string;
	rounds?: number;
	updatedAt: string;
	occurrence?: number;
	closedAt?: string;
	how?: string;
};

export type OpenLoop = Loop & {
	key: string;
	kind: LoopKind;
	pr?: string;
	firstSeen: number;
	lastSeen: number;
};

const FOLLOWUP_SLUG = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;
const MAX_SUMMARY = 240;
const MAX_OWNER = 40;
const MAX_HOW = 240;
export const FIX_ROUND_LIMIT = 3;

/** Pure: parse and validate a canonical loop key, or undefined when malformed or credential-shaped. */
export function parseLoopKey(raw: string): ParsedLoopKey | undefined {
	const key = raw.trim();
	if (key !== raw || !key || looksSecret(key)) return undefined;
	if (key.startsWith("pr:")) {
		const pr = key.slice(3);
		return REF_SHAPES.pr.test(pr) ? { kind: "pr", key, pr } : undefined;
	}
	if (key.startsWith("rollup:")) {
		const pr = key.slice(7);
		return REF_SHAPES.pr.test(pr) ? { kind: "rollup", key, pr } : undefined;
	}
	if (key.startsWith("followup:")) {
		const slug = key.slice(9);
		return FOLLOWUP_SLUG.test(slug) ? { kind: "followup", key } : undefined;
	}
	return undefined;
}

function requireLoopKey(raw: string): ParsedLoopKey {
	if (looksSecret(raw)) throw Error("loops: key holds credential-shaped text and was refused");
	const parsed = parseLoopKey(raw);
	if (!parsed) throw Error("loops: invalid key; expected pr:<owner/repo#n>, rollup:<owner/repo#n>, or followup:<slug>");
	return parsed;
}

/** Pure: the PR ref (`owner/repo#n`) a loop key names for PR reconciliation, or undefined for `followup:` / malformed keys. */
export const loopPrRef = (key: string): string | undefined => parseLoopKey(key)?.pr;

function cleanLine(label: string, raw: string, max: number): string {
	const s = raw.trim();
	if (!s) throw Error(`loops: ${label} must not be empty`);
	if (/[\r\n]/.test(s)) throw Error(`loops: ${label} must be a single line`);
	if (s.length > max) throw Error(`loops: ${label} must be at most ${max} characters`);
	if (looksSecret(s)) throw Error(`loops: ${label} holds credential-shaped text and was refused`);
	return s;
}

function toOpenLoop(item: Item): OpenLoop | undefined {
	const parsed = parseLoopKey(item.dedupKey);
	if (!parsed) return undefined;
	const p = item.payload as Partial<Loop>;
	return {
		key: item.dedupKey,
		kind: parsed.kind,
		...(parsed.pr ? { pr: parsed.pr } : {}),
		owner: typeof p.owner === "string" && p.owner ? p.owner : "Steward",
		summary: typeof p.summary === "string" ? p.summary : "",
		...(typeof p.rounds === "number" ? { rounds: p.rounds } : {}),
		updatedAt: typeof p.updatedAt === "string" ? p.updatedAt : new Date(item.lastSeen).toISOString(),
		...(typeof p.occurrence === "number" ? { occurrence: p.occurrence } : {}),
		firstSeen: item.firstSeen,
		lastSeen: item.lastSeen,
	};
}

type SetLoopInput = {
	key: string;
	summary: string;
	rounds?: number;
	owner?: string;
};

type SetLoopResult = {
	loop: OpenLoop;
	action: "created" | "updated" | "reopened";
};

function nextLoopPayload(
	prior: Item | undefined,
	{ summary, owner, rounds, iso }: { summary: string; owner?: string; rounds?: number; iso: string },
): Loop {
	const prev = (prior?.payload ?? {}) as Partial<Loop>;
	const isOpen = prior !== undefined && prior.status !== "resolved";
	const prevOcc = typeof prev.occurrence === "number" ? prev.occurrence : prior ? 1 : 0;
	const occurrence = isOpen ? prevOcc || 1 : prevOcc + 1;
	const keptOwner = isOpen && typeof prev.owner === "string" ? prev.owner : "Steward";
	const keptRounds = isOpen && typeof prev.rounds === "number" ? prev.rounds : undefined;
	const resolvedRounds = rounds ?? keptRounds;
	return {
		owner: owner ?? keptOwner,
		summary,
		...(resolvedRounds !== undefined ? { rounds: resolvedRounds } : {}),
		updatedAt: iso,
		occurrence,
	};
}

/**
 * Create, update, or reopen one loop inside a single transaction. On an open row, omitting `rounds` keeps the existing
 * count so summary updates never erase a PR's fix-round counter; on a new or reopened row, `rounds` is set only when given.
 * Every reopen increments `occurrence` so in-flight reconciler lookups from an older occurrence cannot close the new one.
 */
export function setLoop(store: Store, input: SetLoopInput, now = new Date()): SetLoopResult {
	const parsed = requireLoopKey(input.key);
	const summary = cleanLine("summary", input.summary, MAX_SUMMARY);
	const owner = input.owner !== undefined ? cleanLine("owner", input.owner, MAX_OWNER) : undefined;
	if (input.rounds !== undefined && (!Number.isInteger(input.rounds) || input.rounds < 0))
		throw Error(`loops: --rounds must be a non-negative integer, got ${input.rounds}`);
	const ms = now.getTime();
	const iso = now.toISOString();
	return store.tx(() => {
		const payload = nextLoopPayload(store.items.get(LOOPS, parsed.key), {
			summary,
			owner,
			rounds: input.rounds,
			iso,
		});
		const observed = store.items.observe({
			source: LOOPS,
			kind: parsed.kind,
			dedupKey: parsed.key,
			mode: "silenced",
			...(parsed.pr ? { subject: { kind: "pr", id: parsed.pr } } : {}),
			payload,
			now: ms,
		});
		const loop = toOpenLoop(observed.item);
		if (!loop) throw Error(`loops: failed to read back ${parsed.key}`);
		const action = observed.created ? "created" : observed.reopened ? "reopened" : "updated";
		return { loop, action };
	});
}

/** Every open loop, in insertion order. */
export function loopsOpen(store: Store): OpenLoop[] {
	return store.items
		.list({ source: LOOPS, status: ["triggered", "acknowledged"] })
		.map(toOpenLoop)
		.filter((l): l is OpenLoop => l !== undefined);
}

/** Close one open loop by canonical key. Returns the closed loop, or undefined when not open. */
export function closeLoop(store: Store, rawKey: string, rawHow?: string, now = new Date()): OpenLoop | undefined {
	const parsed = requireLoopKey(rawKey);
	const how = rawHow !== undefined && rawHow.trim() !== "" ? cleanLine("how", rawHow, MAX_HOW) : undefined;
	return store.tx(() => {
		const cur = store.items.get(LOOPS, parsed.key);
		if (!cur || cur.status === "resolved") return undefined;
		const before = toOpenLoop(cur);
		store.items.resolve(LOOPS, parsed.key, now.getTime(), {
			closedAt: now.toISOString(),
			...(how ? { how } : {}),
		});
		return before;
	});
}

/** Close every open loop for which `why` returns a closure reason, in one transaction. Returns how many closed. */
function closeLoopsWhere(store: Store, why: (l: OpenLoop) => string | undefined, now = new Date()): number {
	return store.tx(() => {
		let n = 0;
		for (const l of loopsOpen(store)) {
			const how = why(l);
			if (!how) continue;
			store.items.resolve(LOOPS, l.key, now.getTime(), { closedAt: now.toISOString(), how });
			n++;
		}
		return n;
	});
}

export type LoopPrSnap = { pr: string; firstSeen: number; occurrence: number | undefined };

/** Open PR-bearing loops (`pr:` and `rollup:`) captured before async lookups so a reopen mid-pass is never closed. */
export function openLoopPrs(store: Store): Map<string, LoopPrSnap> {
	const out = new Map<string, LoopPrSnap>();
	for (const l of loopsOpen(store)) {
		const pr = loopPrRef(l.key);
		if (pr) out.set(l.key, { pr, firstSeen: l.firstSeen, occurrence: l.occurrence });
	}
	return out;
}

/** Close PR-bearing loops for which `doneReason(pr)` returns a reason, only when the captured occurrence is still open. */
export function closeDonePrLoops(
	store: Store,
	snaps: Map<string, LoopPrSnap>,
	doneReason: (pr: string) => string | undefined,
	now = new Date(),
): number {
	if (!snaps.size) return 0;
	return closeLoopsWhere(
		store,
		(l) => {
			const snap = snaps.get(l.key);
			if (!snap || l.firstSeen !== snap.firstSeen || l.occurrence !== snap.occurrence) return undefined;
			return doneReason(snap.pr);
		},
		now,
	);
}

/** Whether the Steward has explicitly recorded cutover to the database-backed loops ledger. */
export function hasLoopsCutover(store: Store): boolean {
	const v = store.state.get<{ at?: unknown }>(LOOPS_CUTOVER_KEY);
	return Boolean(v && typeof v.at === "string" && v.at.length > 0);
}

/** Record explicit cutover to the database-backed loops ledger (`migrated` with open loops, or `empty` when explicitly acknowledged). */
export function recordLoopsCutover(
	store: Store,
	now = new Date(),
	mode: "migrated" | "empty" = loopsOpen(store).length > 0 ? "migrated" : "empty",
): string {
	const at = now.toISOString();
	store.state.set(LOOPS_CUTOVER_KEY, { at, mode });
	return at;
}

/** Compact one-line rendering for `chamberlain loops list`. */
export function formatLoopLine(l: OpenLoop): string {
	const parts = [l.key];
	if (l.rounds !== undefined) parts.push(`rounds=${l.rounds}`);
	parts.push(`owner=${l.owner}`);
	parts.push(`${l.summary} (updated ${l.updatedAt.slice(0, 16)}Z)`);
	return parts.join(" | ");
}
