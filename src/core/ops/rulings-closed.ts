/**
 * Retire on task close (#178): a ruling with `untilClosed: "<owner>/<repo>#<n>"` leaves force, as `until-closed`, once GitHub shows that issue
 * closed or that pull request closed or merged. The daemon runs this with the held-ledger reconciler's ref pass (src/core/decide/hold-reconcile.ts),
 * on the same GitHub reader (src/core/gh.ts) and the same lookup (src/core/decide/hold-lookup.ts). The record stays, with what was seen.
 *
 * Only positive evidence retires a ruling. A lookup that fails (an API error, a rate limit, a reference that is neither an issue nor a PR, an
 * answer that does not say) leaves the ruling in force and raises an alarm naming it, cleared once that reference reads again. A
 * retirement that fails raises its own alarm, kept open until the retirement succeeds or the reference reads live.
 */
import { type GhRead, lookup, type Seen } from "../decide/hold-lookup.ts";
import type { Store } from "../store/store.ts";
import { readRulings } from "./rulings.ts";
import { retireRuling } from "./rulings-change.ts";

/** How often the pass runs (the ref pass's own interval) and the most references it reads in one pass. */
export const CLOSED_PASS_MS = 10 * 60_000;
const MAX_REFS = 20;
const STATE_KEY = "rulings-until-closed";
/** The references whose last read or retirement failed, so an alarm is still cleared when nothing waits on one any more. */
const FAILING_KEY = "rulings-until-closed-failing";
export const alarmKey = (ref: string) => `ruling-until-closed:${ref}`;
export const retireAlarmKey = (ref: string) => `ruling-retire-failed:${ref}`;
const UNTIL_CLOSED_ALARM = "ruling-until-closed:";
const RETIRE_FAILED_ALARM = "ruling-retire-failed:";

/** The until-closed reference an alarm key names, or undefined for any other alarm. */
function untilClosedAlarmRef(key: string): string | undefined {
	if (key.startsWith(UNTIL_CLOSED_ALARM)) return key.slice(UNTIL_CLOSED_ALARM.length) || undefined;
	if (key.startsWith(RETIRE_FAILED_ALARM)) return key.slice(RETIRE_FAILED_ALARM.length) || undefined;
	return undefined;
}

export type ClosedDeps = {
	store: Store;
	gh?: GhRead;
	now: number;
	alarm: (key: string, title: string, summary: string) => void;
	clearAlarm: (key: string) => void;
	/** Run even when the last pass was under CLOSED_PASS_MS ago (tests, and a forced check). */
	force?: boolean;
};
export type ClosedResult = { ran: boolean; retired: string[]; live: string[]; failed: { ref: string; why: string }[] };

/** What GitHub says of one `<owner>/<repo>#<n>`: an issue first; a reference that is a pull request is read as one. Rejects on a failed read. */
async function closedState(ref: string, gh: GhRead, now: number): Promise<Seen> {
	const seeing = { seenLive: {}, now };
	const issue = await lookup("issue", ref, gh, seeing);
	if (issue.state !== "unknown") return issue;
	const pr = await lookup("pr", ref, gh, seeing);
	return pr.state === "unknown" ? { state: "unknown", why: `${issue.why}; ${pr.why}` } : pr;
}

/** The live rulings (in force or proposed) that wait on a reference, by reference. */
function waiting(store: Store): Map<string, string[]> {
	const by = new Map<string, string[]>();
	for (const r of readRulings(store))
		if (r.status !== "retired" && r.untilClosed) by.set(r.untilClosed, [...(by.get(r.untilClosed) ?? []), r.id]);
	return by;
}

/** One reference: retire its rulings when it is done, keep them when it is live, alarm when it cannot be read. */
async function checkRef(d: ClosedDeps, ref: string, ids: string[], out: ClosedResult) {
	let seen: Seen;
	try {
		if (!d.gh) throw Error("no GitHub reader is configured");
		seen = await closedState(ref, d.gh, d.now);
	} catch (e) {
		seen = { state: "unknown", why: String((e as Error).message ?? e).slice(0, 160) };
	}
	if (seen.state === "unknown") {
		out.failed.push({ ref, why: seen.why });
		d.alarm(
			alarmKey(ref),
			`Ruling${ids.length > 1 ? "s" : ""} ${ids.join(", ")}: could not read ${ref}`,
			`${ids.join(", ")} last until ${ref} closes. It could not be read (${seen.why}), so ${ids.length > 1 ? "they stay" : "it stays"} in force. Check the reference and the GitHub reader (the gh setting), or retire it on the rulings page.`,
		);
		return;
	}
	d.clearAlarm(alarmKey(ref));
	if (seen.state === "live") {
		d.clearAlarm(retireAlarmKey(ref));
		out.live.push(...ids);
		return;
	}
	for (const id of ids) {
		retireRuling(d.store, id, { how: "until-closed", why: seen.saw }, () => d.now);
		out.retired.push(id);
	}
	// Cleared only once they are all retired: clearing first would reopen it, and notify again, on every pass that fails.
	d.clearAlarm(retireAlarmKey(ref));
}

/**
 * A reference whose rulings were retired by hand has nothing left to alarm about. Also clears leftover until-closed alarms whose
 * reference no live ruling waits on, including ones raised before the failing list existed (#185). Unrelated alarms are left alone.
 * Returns the failing ones still waited on.
 */
function dropAbandoned(d: ClosedDeps, by: Map<string, string[]>): string[] {
	const failing = d.store.state.get<string[]>(FAILING_KEY) ?? [];
	const waited = failing.filter((ref) => by.has(ref));
	const abandoned = new Set(failing.filter((x) => !by.has(x)));
	for (const item of d.store.items.list({ source: "alarm", status: ["triggered", "acknowledged"] })) {
		const ref = untilClosedAlarmRef(item.dedupKey);
		if (ref && !by.has(ref)) abandoned.add(ref);
	}
	for (const ref of abandoned) {
		d.clearAlarm(alarmKey(ref));
		d.clearAlarm(retireAlarmKey(ref));
	}
	if (waited.length !== failing.length) d.store.state.set(FAILING_KEY, waited);
	return waited;
}

/** Pure: the next `n` of `refs` (in sorted order) after `after`, wrapping round, so every reference gets its turn however many stay open. */
export function nextRefs(refs: string[], after: string | undefined, n: number): string[] {
	const sorted = [...refs].sort();
	const start =
		after === undefined
			? 0
			: Math.max(
					0,
					sorted.findIndex((r) => r > after),
				);
	return [...sorted.slice(start), ...sorted.slice(0, start)].slice(0, n);
}

/**
 * The pass: every live ruling with `untilClosed`, at most MAX_REFS references (each read once however many rulings name it), at most every
 * CLOSED_PASS_MS. Past MAX_REFS, each pass starts after the last reference the one before it read, so none waits forever behind open ones.
 * Never throws for a reference: a failure is an alarm and the ruling stays in force.
 */
export async function retireClosedRulings(d: ClosedDeps): Promise<ClosedResult> {
	const out: ClosedResult = { ran: false, retired: [], live: [], failed: [] };
	const by = waiting(d.store);
	const failing = dropAbandoned(d, by);
	if (!by.size) return out;
	const prior = d.store.state.get<{ lastAt: number; lastRef?: string }>(STATE_KEY);
	const last = prior?.lastAt ?? 0;
	if (!d.force && d.now - last < CLOSED_PASS_MS && d.now >= last) return out;
	const refs = nextRefs([...by.keys()], prior?.lastRef, MAX_REFS);
	d.store.state.set(STATE_KEY, { lastAt: d.now, ...(refs.length ? { lastRef: refs[refs.length - 1] } : {}) });
	out.ran = true;
	for (const ref of refs) {
		const ids = by.get(ref) ?? [];
		try {
			await checkRef(d, ref, ids, out);
		} catch (e) {
			// A retirement that throws (a failed write) keeps that ref's rulings in force and alarms on it; the other refs still get their turn.
			const why = `could not retire: ${String((e as Error).message ?? e).slice(0, 160)}`;
			out.failed.push({ ref, why });
			d.alarm(
				retireAlarmKey(ref),
				`Ruling${ids.length > 1 ? "s" : ""} ${ids.join(", ")}: could not retire on ${ref}`,
				`${ref} reads as closed, but retiring ${ids.join(", ")} failed (${why}). Retire it on the rulings page, or wait for the next pass.`,
			);
		}
	}
	const unread = failing.filter((ref) => !refs.includes(ref));
	d.store.state.set(FAILING_KEY, [...unread, ...out.failed.map((f) => f.ref)]);
	return out;
}
