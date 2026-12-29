/** The Steward health ticker: the hand-off wake it sends and the tick that measures and publishes the health. */

import type { Store } from "../store/store.ts";
import { formatHealth, HEALTH_KEY, type Health, readHealth } from "./steward-health.ts";
import { HEALTH_CONFIG } from "./steward-health-config.ts";

type HealthTickerDeps = {
	store: Store;
	collect: () => Promise<Health>;
	now?: () => number;
	/** Queues the hand-off wake for this session, under `handoffDeliveryId(session)`. Absent (the adapter cannot say how a Steward hands off): the operator is asked instead. */
	handoff?: (h: Health, session: string) => void;
	handoffRecommendation?: string;
	ask?: (raw: object) => Promise<void>;
	/** The server name shown on the hand-off question: the one the Steward runs on. */
	server?: () => string;
	/** True when the last compaction of this Steward did not bring its context under the line: compaction cannot help, so the verdict is HAND OFF. */
	compactFailed?: (h: Health) => boolean;
	/** A context fallback can ask for a hand-off without waiting for the next hourly quality check. */
	contextHandoff?: () => { thread: string; session: string; reason: string } | undefined;
	/**
	 * The Steward's session now (`StewardProbe.contextSession`, what a reading records as its `contextSession`) and whether its turn is still running.
	 * A wake that starts a fresh session leaves the stored reading describing one that is over, so a session that differs from the stored reading's is
	 * measured at once, not at the next hour. A reading taken while that session's first turn was running holds nothing completed to measure, so it
	 * is measured once more when the turn ends. A Steward that runs its turns back to back is never seen between two of them, so the session's first
	 * completed turn (`completedTurn`) ends that reading too.
	 */
	session?: () => { session?: string; pending?: boolean; completedTurn?: number } | undefined;
};

/** When the ticker last started a hand-off (or asked for one) and for which thread: the record that keeps early measurements from telling a thread twice in an hour. */
const HANDOFF_STARTED_KEY = "steward-handoff-started";
type HandoffStarted = { thread?: string; session: string; at: number };

/** A compaction that left the context above the line is a quality signal compaction cannot fix: the same verdict as any other, with its own line in the report. */
function escalateFailedCompaction(h: Health): Health {
	const next: Health = { ...h, verdict: "HAND OFF", elevated: [...new Set([...h.elevated, "compaction"])] };
	next.report = `${formatHealth(next)}\nThe last compaction did not bring the context under the compaction line; compacting again would repeat it, so this Steward needs a hand-off.`;
	return next;
}

/** The collected health, or a WATCH that says the transcript could not be read: a failure is never read as OK. */
async function collectOrUnavailable(collect: () => Promise<Health>, now: number): Promise<Health> {
	try {
		return await collect();
	} catch {
		const h: Health = {
			at: new Date(now).toISOString(),
			verdict: "WATCH",
			replies: 0,
			breaks: 0,
			selfReads: 0,
			threadRereads: 0,
			elevated: [],
			unknown: ["Steward transcript unavailable"],
			report: "",
		};
		h.report = formatHealth(h);
		return h;
	}
}

/** A HAND OFF for one session: the adapter's own hand-off wake, or else one question to the operator (once per session, by its queue tag). */
async function startHandoff(deps: HealthTickerDeps, h: Health, session: string): Promise<void> {
	if (deps.handoff) {
		deps.handoff(h, session);
		return;
	}
	if (!deps.ask) return;
	const tag = `steward-health:${session}`;
	if (deps.store.items.list({ source: "queue" }).some((i) => i.payload.tag === tag)) return;
	const recommendation = deps.handoffRecommendation ?? "the Steward hand-off procedure";
	await deps.ask({
		kind: "only-you",
		title: "Steward quality has slipped and needs a handoff",
		context:
			h.report +
			(h.handoffReason
				? `\nRecommend ${recommendation}.`
				: `\nQuality signals (format slips or repeat reads) are past their limits, which compaction does not fix. Recommend ${recommendation}; nothing starts automatically.`),
		options: [{ label: "Hand off now" }, { label: "Not yet" }],
		recommended: 0,
		thread: "Steward",
		server: deps.server?.() ?? "main",
		threadId: h.thread,
		tag,
	});
}

/**
 * One daemon owns this tick. A HAND OFF verdict starts the hand-off itself when the adapter can say how (`handoff`: it queues the hand-off
 * wake in the outbox, so the relay's attempts, pauses and dead-letter rules apply and nothing is sent from here). Without that, or without
 * a session to name, it asks the operator through the decision queue (`ask`), as before; its queue tag survives a crash between ask.ts and
 * our result write. Either way a session is handled once: the outbox row (or the queue item) is the record, so a restart or a compaction
 * never repeats it.
 */
export function healthTicker(deps: HealthTickerDeps) {
	let busy = false;
	return async () => {
		const now = (deps.now ?? Date.now)(),
			prior = readHealth(deps.store);
		const fallback = deps.contextHandoff?.();
		const urgent = fallback && (fallback.session !== prior?.contextSession || fallback.reason !== prior?.handoffReason);
		const moved = sessionMoved(prior, deps.session?.());
		if (busy || (!urgent && !moved && prior && now - Date.parse(prior.at) < HEALTH_CONFIG.intervalMs)) return;
		busy = true;
		try {
			const collected = await collectOrUnavailable(deps.collect, now);
			const h = applyHandoff(deps, collected, fallback);
			deps.store.state.set(HEALTH_KEY, h);
			if (h.verdict !== "HAND OFF" || !h.session) return;
			// Measuring on a new session must not start a hand-off a session at a time: a thread told within the hour is not told again until the hour is up.
			if (!urgent && handedOffWithinInterval(deps.store, h, now)) return;
			await startHandoff(deps, h, h.session);
			noteHandoffStarted(deps.store, h, h.session, now);
		} finally {
			busy = false;
		}
	};
}

/** The Steward is in a session the stored reading did not measure, or the turn it was measured in has ended since: measure now, not at the hour. */
function sessionMoved(prior: Health | undefined, live: ReturnType<NonNullable<HealthTickerDeps["session"]>>): boolean {
	if (prior?.contextSession === undefined || live?.session === undefined) return false;
	if (live.session !== prior.contextSession) return true;
	if (firstTurnDone(prior, live.completedTurn)) return true;
	// The turn it was measured in is over: worth another look only when that reading lacked a completed turn or the context size.
	return (
		prior.contextPending === true && !live.pending && (prior.completedTurn === undefined || prior.tokens === undefined)
	);
}

/** The stored reading was taken before the session had completed a turn, and it has completed one since. True once: the next reading records the turn. */
const firstTurnDone = (prior: Health, completedTurn: number | undefined) =>
	prior.completedTurn === undefined && completedTurn !== undefined;

/** Records the start, unless this session was already told: asking again changes nothing (the outbox row or the queue item is known), so it must not move the pace. */
function noteHandoffStarted(store: Store, h: Health, session: string, now: number) {
	const last = store.state.get<HandoffStarted>(HANDOFF_STARTED_KEY);
	if (last && last.thread === h.thread && last.session === session) return;
	store.state.set(HANDOFF_STARTED_KEY, { thread: h.thread, session, at: now });
}

/** A hand-off was started for this thread less than an interval ago. Only a start records it, so measuring again never slides it forward. */
function handedOffWithinInterval(store: Store, h: Health, now: number): boolean {
	const last = store.state.get<HandoffStarted>(HANDOFF_STARTED_KEY);
	return last !== undefined && last.thread === h.thread && now - last.at < HEALTH_CONFIG.intervalMs;
}

function applyHandoff(
	deps: HealthTickerDeps,
	h: Health,
	fallback: ReturnType<NonNullable<HealthTickerDeps["contextHandoff"]>>,
): Health {
	if (fallback && fallback.session === h.contextSession && fallback.thread === h.thread) {
		const next: Health = {
			...h,
			session: h.session ?? fallback.session,
			verdict: "HAND OFF",
			handoffReason: fallback.reason,
		};
		next.report = `${formatHealth(next)}\n${fallback.reason}`;
		return next;
	}
	return deps.compactFailed?.(h) ? escalateFailedCompaction(h) : h;
}
