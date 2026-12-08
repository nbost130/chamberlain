/**
 * Fresh-context rights transition: a fresh-context wake starts a new provider session asynchronously (`queue_after_active`), so its
 * delivered stamp cannot carry the pre-fresh session's `used`, `session` or `compactions`. Instead it records `freshFrom` (the old
 * session being left) and latches the new session's real baseline on the first observation of the new provider thread / session.
 */
import type { FreshFrom, RightsSent } from "../decide/decide.ts";
import type { RightsStamp } from "../store/store-wakes.ts";

const isNonEmptyText = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const switched = (from: string | undefined, now: string | undefined): boolean => Boolean(from && now && now !== from);

/** Pure: strips empty fields from a `FreshFrom` value, or returns undefined when neither identity is present. */
export function cleanFreshFrom(from: FreshFrom | undefined): FreshFrom | undefined {
	if (!from) return undefined;
	const contextSession = isNonEmptyText(from.contextSession) ? from.contextSession : undefined;
	const session = isNonEmptyText(from.session) ? from.session : undefined;
	return contextSession || session
		? { ...(contextSession ? { contextSession } : {}), ...(session ? { session } : {}) }
		: undefined;
}

/** Pure: parses an optional `freshFrom` field on a stored `RightsSent` record; returns `{ ok: false }` on malformed data. */
export function parseFreshFrom(raw: unknown): { ok: true; value?: FreshFrom } | { ok: false } {
	if (raw === undefined) return { ok: true };
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false };
	const { contextSession, session } = raw as Record<string, unknown>;
	if (contextSession !== undefined && !isNonEmptyText(contextSession)) return { ok: false };
	if (session !== undefined && !isNonEmptyText(session)) return { ok: false };
	const value = cleanFreshFrom({ contextSession, session });
	return { ok: true, ...(value ? { value } : {}) };
}

/**
 * Pure: the full stamp a fresh-context wake command carries. Strips the pre-fresh session's `used`, `session` and `compactions`.
 * When the pre-fresh `contextSession` is known, `compactions` starts at 0 (scoped to the new session once it activates) and `freshFrom`
 * gates adoption until T3 switches away from it; without `contextSession`, `compactions` is omitted so the adapter adopts its first baseline.
 */
export function freshStamp(st: RightsStamp, from?: FreshFrom): RightsStamp {
	const { used: _u, session: _s, compactions: _c, freshFrom: _f, ...base } = st;
	const clean = cleanFreshFrom(from);
	return {
		...base,
		...(clean?.contextSession ? { compactions: 0 } : {}),
		...(clean ? { freshFrom: clean } : {}),
	};
}

export type FreshSettle = {
	record: RightsSent;
	changed: boolean;
	/** True while `used` and `compactions` still belong to the pre-fresh session and must neither be adopted nor judged as lost. */
	awaitingMetrics: boolean;
	/** True while the pre-fresh transcript `session` has not been replaced by the new session yet. */
	awaitingSession: boolean;
};

type NowObs = { contextSession?: string; session?: string; used?: number; compactions?: number };

function applyLatch(
	record: RightsSent,
	now: NowObs,
	flags: { sessSwitched: boolean; awaitingContext: boolean; awaitingSession: boolean; awaitingMetrics: boolean },
): RightsSent {
	const { freshFrom: from, ...rest } = record;
	const remaining = cleanFreshFrom({
		contextSession: flags.awaitingContext ? from?.contextSession : undefined,
		session: flags.awaitingSession ? from?.session : undefined,
	});
	const nextSession = flags.sessSwitched ? now.session : rest.session;
	const nextUsed = !flags.awaitingMetrics && now.used !== undefined ? Math.max(rest.used ?? 0, now.used) : rest.used;
	const nextCompactions = !flags.awaitingMetrics ? (rest.compactions ?? now.compactions) : rest.compactions;
	return {
		...rest,
		...(nextSession !== undefined ? { session: nextSession } : {}),
		...(nextUsed !== undefined ? { used: nextUsed } : {}),
		...(nextCompactions !== undefined ? { compactions: nextCompactions } : {}),
		...(remaining ? { freshFrom: remaining } : {}),
	};
}

/**
 * Pure: settles a `freshFrom`-bearing rights record against the live observation `now`.
 * - While `contextSession` still matches `freshFrom.contextSession` (or is unread), `awaitingMetrics` is true so old-session `used` and
 *   `compactions` are neither adopted nor judged as lost.
 * - While `session` still matches `freshFrom.session` (or is unread), `awaitingSession` is true so `session` equality does not false-fire.
 * - Once either identity differs from `freshFrom`, that field clears and the new session's real baseline latches onto the returned record.
 */
export function settleFresh(record: RightsSent, now: NowObs): FreshSettle {
	const from = record.freshFrom;
	if (!from) return { record, changed: false, awaitingMetrics: false, awaitingSession: false };
	const ctxSwitched = switched(from.contextSession, now.contextSession);
	const sessSwitched = switched(from.session, now.session);
	const awaitingContext = Boolean(from.contextSession) && !ctxSwitched;
	const awaitingSession = Boolean(from.session) && !sessSwitched;
	const awaitingMetrics =
		awaitingContext ||
		(!from.contextSession && awaitingSession && record.used === undefined && record.compactions === undefined);
	if (!ctxSwitched && !sessSwitched) return { record, changed: false, awaitingMetrics, awaitingSession };
	const next = applyLatch(record, now, { sessSwitched, awaitingContext, awaitingSession, awaitingMetrics });
	return { record: next, changed: true, awaitingMetrics, awaitingSession };
}
