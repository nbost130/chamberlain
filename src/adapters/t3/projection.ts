import type { WaitingItem, WaitingRead, WaitQuestion } from "../../core/adapter/adapter-waiting.ts";
import { assessCommand } from "../../risk/command.ts";
import { normalizeWaitKind } from "./state.ts";

/**
 * The shape the T3 adapter expects of a thread projection (`orchestration.getThreadProjection`). Every read of one goes
 * through `checkProjection`: an answer in any other shape throws, so it is a failed read and never an empty thread.
 */
type ProjectionRun = {
	id?: string;
	ordinal?: number;
	status?: string;
	startedAt?: string;
	completedAt?: string;
	requestedAt?: string;
	executedModel?: string | null;
	userMessageId?: string;
};
export type Projection = {
	turnItems: Record<string, unknown>[];
	runs?: ProjectionRun[];
	subagents?: { status?: string }[];
};
export const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

/** Pure: a projection in the shape the reads expect (an object whose `turnItems` is a list of objects), or a throw naming what is wrong. */
export function checkProjection(p: unknown): Projection {
	if (!isObject(p)) throw Error("malformed projection: not an object");
	if (!Array.isArray(p.turnItems)) throw Error("malformed projection: turnItems is not a list");
	if (!p.turnItems.every(isObject)) throw Error("malformed projection: a turn item is not an object");
	for (const k of ["runs", "subagents"] as const)
		if (p[k] !== undefined && !Array.isArray(p[k])) throw Error(`malformed projection: ${k} is not a list`);
	return p as Projection;
}

/**
 * The turn-item types the adapter treats as cards: a question, an approval, a secret, and a link request under any of T3's
 * names. This decides what can CLOSE a hold, so it is strict: an exact request type, or a link-request variant that is a
 * whole `*_request` type name with `link` in it (`link_request`, `machine_link_request`). A type that merely contains
 * "link" (`hyperlink`, `link_preview`) is not a card. `normalizeWaitKind` stays loose on purpose for waking, where
 * matching too much only means an extra wake.
 */
const CARD_TYPES: ReadonlySet<string> = new Set([
	"user_input_request",
	"approval_request",
	"secret_request",
	"link_request",
]);
const LINK_REQUEST_TYPE = /^[a-z]+(?:_[a-z]+)*_request$/;
const isCardType = (type: string): boolean =>
	CARD_TYPES.has(type) ||
	(LINK_REQUEST_TYPE.test(type) && /(?:^|_)link(?:_|$)/.test(type) && normalizeWaitKind(type) === "link_request");

/**
 * The turn-item statuses that mean a card is RESOLVED, in T3's own lifecycle (packages/contracts orchestrationV2.ts, the
 * Orchestrator and the recovery service): `completed` (approved, answered, secret saved), `cancelled` (declined, cancelled, or
 * expired during startup recovery), `failed` (an approval callback lost on a runtime error), `interrupted`. Seeing a card's own
 * item in one of these is the only evidence that closes its hold.
 */
export const TERMINAL_CARD_STATUSES: ReadonlySet<string> = new Set(["completed", "cancelled", "failed", "interrupted"]);
/** The other statuses T3's turn-item schema allows. A card in one of these is still open; its hold stays. */
export const OPEN_CARD_STATUSES: ReadonlySet<string> = new Set(["idle", "pending", "running", "waiting"]);

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const asText = (v: unknown) => (typeof v === "string" ? v : "");

/**
 * Pure: a projection's turn items read as cards (adapter.ts `WaitingRead`). Per item, never all or nothing: one bad item can
 * neither hide another card nor close one. A card item has a type that is a request kind (`isCardType`) and its key is
 * `requestId ?? id` (T3's approval items carry `requestId`; its secret and user-input items carry only `id`), a non-empty
 * string. An item that names a different `threadId` than the thread read belongs to another thread and is passed over.
 * A card with an item in status "waiting" is listed in `cards`. A card is listed in `resolved` only when it has an item in a
 * status of `TERMINAL_CARD_STATUSES` and NO item of it is still going or unreadable: an ID that also appears on an open, unknown
 * or missing status is not resolved, so a card never closes while one of its own items still waits. Every skipped item (no
 * key, no or an unknown status) gets a reason in `ignored`. Items that are not cards, and items with no type, are passed over.
 *
 * The projection is a BOUNDED window of the thread's history (T3's `buildBoundedThreadProjection`; the RPC drops its
 * `hasMoreHistory` flag), so a card missing from it may still be waiting: absence is never read as anything.
 */
export function readCards(
	turnItems: readonly unknown[],
	threadId: string,
): { ok: true; cards: WaitingItem[]; resolved: string[]; ignored: string[] } {
	const scan: CardScan = { ignored: [], terminal: new Set(), notDone: new Set(), waiting: new Map() };
	for (const [n, i] of turnItems.entries()) scanCardItem(scan, n, i, threadId);
	const { ignored, terminal, notDone, waiting } = scan;
	const cards: WaitingItem[] = [...waiting].map(([id, c]) => cardOf(id, c));
	const resolved = [...terminal].filter((id) => !notDone.has(id));
	for (const id of terminal)
		if (notDone.has(id)) ignored.push(`card ${id} has a terminal item and one still going or unreadable: not resolved`);
	return { ok: true, cards, resolved, ignored };
}

/** What `readCards` has gathered so far, item by item. */
type CardScan = {
	ignored: string[];
	terminal: Set<string>;
	notDone: Set<string>;
	waiting: Map<string, { item: Record<string, unknown>; type: string }>;
};

/** One turn item's part in a `readCards` pass: it is passed over, ignored with a reason, or filed as terminal, not done or waiting. */
function scanCardItem(scan: CardScan, n: number, i: unknown, threadId: string): void {
	const { ignored, terminal, notDone, waiting } = scan;
	if (!isObject(i) || !nonEmpty(i.type) || !isCardType(i.type)) return;
	if (i.threadId !== undefined && i.threadId !== null && i.threadId !== threadId) return;
	const at = `card item ${n} (${i.type})`;
	const id = i.requestId ?? i.id;
	if (!nonEmpty(id)) {
		ignored.push(`${at} has no valid request id`);
		return;
	}
	if (typeof i.status !== "string" || i.status === "") {
		ignored.push(`${at} ${id} has no status`);
		notDone.add(id);
		return;
	}
	if (TERMINAL_CARD_STATUSES.has(i.status)) {
		terminal.add(id);
		return;
	}
	notDone.add(id);
	if (!OPEN_CARD_STATUSES.has(i.status)) {
		ignored.push(`${at} ${id} has an unknown status ${JSON.stringify(i.status).slice(0, 40)}`);
		return;
	}
	if (i.status === "waiting" && !waiting.has(id)) waiting.set(id, { item: i, type: i.type });
}

/** The waiting card a waiting item makes. */
function cardOf(id: string, c: { item: Record<string, unknown>; type: string }): WaitingItem {
	const type = normalizeWaitKind(c.type) as WaitingItem["type"];
	if (type === "approval_request")
		return { type, requestId: id, label: "", questions: [], commandAssessment: assessCommand(c.item) };
	const questions = (Array.isArray(c.item.questions) ? c.item.questions.filter(isObject) : []) as (WaitQuestion & {
		header?: string;
	})[];
	return {
		type,
		requestId: id,
		label: asText(c.item.label) || asText(c.item.prompt) || asText(questions[0]?.header),
		questions,
	};
}

/**
 * Pure: a projection read as a `WaitingRead`. A projection in any other shape is `ok: false`; otherwise its card items are read
 * one by one (`readCards`). The projection is a bounded window of the thread's history, so the read lists what it SAW, never
 * everything the thread waits on.
 */
export function waitingOf(raw: unknown, threadId: string): WaitingRead {
	let p: Projection;
	try {
		p = checkProjection(raw);
	} catch (e) {
		return { ok: false, reason: (e as Error).message };
	}
	return readCards(p.turnItems, threadId);
}
