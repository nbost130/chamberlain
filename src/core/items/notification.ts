/**
 * The one function that decides whether an item sends a notification, and whether it sends another.
 *
 * Every re-notification in Chamberlain goes through `decideNotification`: a sweep finding that persists, a dead-man alarm that
 * stays true, a wake that must go out once, a question nobody has answered. (An item is what monitoring tools call an alert;
 * what it sends to the Steward is a notification, which Chamberlain calls a wake.) A source says what it wants as a
 * `RepeatPolicy` (how long to wait between notifications, and how many to send at most); this function says whether it is
 * time. Nothing else may keep a "seen", "already sent" or "last notified" record, and `src/architecture.test.ts` fails if
 * something does.
 *
 * The item's mode picks which counters it reads and advances:
 *   silenced  never notifies (Alertmanager: a silenced alert is still tracked).
 *   shadow    counts what it WOULD have sent, in the shadow columns, and notifies nobody.
 *   live      counts real notifications, in the live columns.
 * The two pairs are kept apart, so an item that has been in shadow mode for a month and is then switched live notifies for
 * the first time: a would-be notification is never mistaken for one that was sent.
 */
import type { ItemMode, ItemStatus, RepeatPolicy } from "../store/store.ts";

/**
 * The item source of the record of which wakes already went out: one item per dedup key, notified once, so none goes
 * again. (Alertmanager keeps the same record and calls it its notification log.)
 */
export const NOTIFICATION_LOG = "notification-log";

/** One notification, ever. */
export const NOTIFY_ONCE: RepeatPolicy = { intervalsMs: [], maxNotifications: 1 };

/** Notify again `everyMs` after each notification, for as long as the item persists, at most `max` times (default: without end). Alertmanager's `repeat_interval`. */
export const repeatEvery = (everyMs: number, max = Number.POSITIVE_INFINITY): RepeatPolicy => ({
	intervalsMs: [everyMs],
	maxNotifications: max,
});

/** Notify, then again after each of `intervalsMs` in turn (the last repeats), at most `max` times: a repeat interval that grows. */
export const repeatAtIntervals = (intervalsMs: readonly number[], max: number): RepeatPolicy => ({
	intervalsMs,
	maxNotifications: max,
});

/** The notification-relevant part of an item. */
export type NotificationState = {
	status: ItemStatus;
	mode: ItemMode;
	notificationCount: number;
	nextNotificationAt: number | null;
	shadowNotificationCount: number;
	shadowNextNotificationAt: number | null;
	reportedSig?: string | null;
	shadowReportedSig?: string | null;
};

export type NotificationReason =
	| "new"
	| "sig-changed"
	| "repeat-due"
	| "suppressed"
	| "acknowledged"
	| "resolved"
	| "silenced";

export type NotificationInput = {
	/** Canonical signature of the item's material fields (excluding volatile timestamps/run IDs). */
	contentSig?: string;
	/** When true, a changed contentSig re-arms and notifies immediately (even under NOTIFY_ONCE or active cooldown). */
	rearmOnChange?: boolean;
};

export type NotificationDecision = {
	/** A real notification goes out now (live mode). */
	notify: boolean;
	/** Shadow mode: one would have gone out now. */
	wouldNotify: boolean;
	/** The counters to store after this decision, for the mode's own pair. Unchanged when nothing is sent. */
	count: number;
	nextAt: number | null;
	/** Signature to record if notified (unchanged when idle). */
	sig: string | null;
	/** Machine-readable reason for the decision. */
	reason: NotificationReason;
};

function nextStepMs(policy: RepeatPolicy, count: number): number | undefined {
	if (count >= policy.maxNotifications || !policy.intervalsMs.length) return undefined;
	return policy.intervalsMs[Math.min(count - 1, policy.intervalsMs.length - 1)];
}

function isSigChanged(input: NotificationInput | undefined, prevSig: string | null): boolean {
	return Boolean(
		input?.rearmOnChange && input.contentSig !== undefined && prevSig !== null && input.contentSig !== prevSig,
	);
}

type FireInput = {
	live: boolean;
	count: number;
	step: number | undefined;
	now: number;
	sig: string | null;
	reason: NotificationReason;
};

function fireDecision(f: FireInput): NotificationDecision {
	return {
		notify: f.live,
		wouldNotify: !f.live,
		count: f.count,
		nextAt: f.step === undefined ? null : f.now + f.step,
		sig: f.sig,
		reason: f.reason,
	};
}

function blockedReason(
	s: NotificationState,
	policy: RepeatPolicy,
	sigChanged: boolean,
): NotificationReason | undefined {
	if (s.mode === "silenced") return "silenced";
	if (s.status === "resolved") return "resolved";
	if (s.status === "acknowledged" && !sigChanged) return "acknowledged";
	if (policy.maxNotifications < 1) return "suppressed";
	return undefined;
}

function isRepeatDue(policy: RepeatPolicy, count: number, due: number | null, now: number): boolean {
	if (count >= policy.maxNotifications) return false;
	return (due !== null && now >= due) || (due === null && policy.intervalsMs.length > 0);
}

/**
 * Pure. Whether the item notifies at `now`: never while it is resolved or its mode is silenced; the first
 * time it is seen; immediately when `rearmOnChange` is set and `contentSig` changed from the previously
 * reported signature; otherwise once `nextNotificationAt` has passed, until the policy's maximum is reached
 * (never while acknowledged unless `rearmOnChange` sees a material signature change).
 */
export function decideNotification(
	s: NotificationState,
	policy: RepeatPolicy,
	now: number,
	input?: NotificationInput,
): NotificationDecision {
	const live = s.mode === "live";
	const count = live ? s.notificationCount : s.shadowNotificationCount;
	const due = live ? s.nextNotificationAt : s.shadowNextNotificationAt;
	const prevSig = live ? (s.reportedSig ?? null) : (s.shadowReportedSig ?? null);
	const idle = (reason: NotificationReason): NotificationDecision => ({
		notify: false,
		wouldNotify: false,
		count,
		nextAt: due,
		sig: prevSig,
		reason,
	});
	const sigChanged = isSigChanged(input, prevSig);
	const blocked = blockedReason(s, policy, sigChanged);
	if (blocked) return idle(blocked);
	const sig = input?.contentSig ?? prevSig;
	if (sigChanged) {
		const step = policy.maxNotifications > 1 ? policy.intervalsMs[0] : undefined;
		return fireDecision({ live, count: count + 1, step, now, sig, reason: "sig-changed" });
	}
	if (count === 0) return fireDecision({ live, count: 1, step: nextStepMs(policy, 1), now, sig, reason: "new" });
	if (!isRepeatDue(policy, count, due, now)) return idle("suppressed");
	return fireDecision({ live, count: count + 1, step: nextStepMs(policy, count + 1), now, sig, reason: "repeat-due" });
}
