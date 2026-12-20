/**
 * Cross-tick "already reported" ledger built on Chamberlain's one item system (`items` table + `decideNotification`).
 * Two-phase contract: `checkReported()` previews read-only; `recordReported()` commits atomically after delivery.
 */
import type { NotificationReason } from "../items/notification.ts";
import type { Item, ItemMode, Store, Subject } from "../store/store.ts";
import {
	canonicalReportSource,
	cleanReportedText,
	normalizeCandidate,
	REPORT_KIND,
	REPORT_SOURCE_PREFIX,
	type ReportedCandidate,
	type ReportedPolicyConfig,
	type ReportedPolicyFile,
	type ResolvedReportedPolicy,
	resolveReportedPolicy,
	validateReportedKey,
} from "./reported-policy.ts";

export {
	loadReportedPolicies,
	parseDurationMs,
	parseSubject,
	REPORT_KIND,
	REPORT_SOURCE_PREFIX,
	type ReportedCandidate,
	type ReportedPolicyConfig,
	type ReportedPolicyPreset,
	resolveReportedPolicy,
} from "./reported-policy.ts";

type ReportedEvaluation = {
	key: string;
	sig: string;
	summary?: string;
	subject?: Subject;
	action: "report" | "suppress";
	notify: boolean;
	wouldNotify: boolean;
	reason: NotificationReason;
	created: boolean;
	reopened: boolean;
	priorSig: string | null;
	lastReportedAt: number | null;
	notificationCount: number;
};

export type CheckReportedResult = {
	source: string;
	mode: ItemMode;
	policy: ResolvedReportedPolicy;
	report: ReportedEvaluation[];
	suppress: ReportedEvaluation[];
	items: ReportedEvaluation[];
};

export type RecordReportedResult = CheckReportedResult & {
	recorded: number;
	resolvedAbsent: string[];
};

export type ReportedRecord = {
	source: string;
	key: string;
	status: Item["status"];
	mode: ItemMode;
	summary: string;
	subject: Subject | null;
	reportedSig: string | null;
	shadowReportedSig: string | null;
	lastReportedAt: number | null;
	shadowLastReportedAt: number | null;
	notificationCount: number;
	shadowNotificationCount: number;
	nextNotificationAt: number | null;
	firstSeen: number;
	lastSeen: number;
	note?: string;
};

const MAX_NOTE = 240;

type EvalDecision = {
	notify: boolean;
	wouldNotify: boolean;
	reason: NotificationReason;
	created: boolean;
	reopened: boolean;
};

function buildEvaluation(
	c: ReturnType<typeof normalizeCandidate>,
	mode: ItemMode,
	res: EvalDecision,
	stats: { priorSig: string | null; lastReportedAt: number | null; notificationCount: number },
): ReportedEvaluation {
	const shouldSurface = mode === "live" ? res.notify : res.wouldNotify;
	return {
		key: c.key,
		sig: c.sig,
		...(c.summary ? { summary: c.summary } : {}),
		...(c.subject ? { subject: c.subject } : {}),
		action: shouldSurface ? "report" : "suppress",
		...res,
		...stats,
	};
}

function summarizeResult(
	source: string,
	mode: ItemMode,
	policy: ResolvedReportedPolicy,
	items: ReportedEvaluation[],
): CheckReportedResult {
	return {
		source,
		mode,
		policy,
		report: items.filter((i) => i.action === "report"),
		suppress: items.filter((i) => i.action === "suppress"),
		items,
	};
}

type ReportedBatchInput = {
	source: string;
	candidates: readonly ReportedCandidate[];
	mode?: ItemMode;
	policy?: ReportedPolicyConfig;
	policyFile?: ReportedPolicyFile;
	now?: number;
};

function resolveBatchContext(input: ReportedBatchInput) {
	const source = canonicalReportSource(input.source);
	const mode: ItemMode = input.mode ?? "live";
	const policy = resolveReportedPolicy(source, input.policy, input.policyFile);
	const now = input.now ?? Date.now();
	return { source, mode, policy, now };
}

/** Read-only check: evaluates candidates via `store.items.preview()` without mutating SQLite. */
export function checkReported(store: Store, input: ReportedBatchInput): CheckReportedResult {
	const { source, mode, policy, now } = resolveBatchContext(input);
	const live = mode === "live";

	const items = input.candidates.map((raw) => {
		const c = normalizeCandidate(raw);
		const res = store.items.preview({
			source,
			kind: REPORT_KIND,
			dedupKey: c.key,
			mode,
			subject: c.subject,
			repeat: policy.repeat,
			contentSig: c.sig,
			rearmOnChange: policy.rearmOnChange,
			now,
		});
		const prior = res.item;
		return buildEvaluation(c, mode, res, {
			priorSig: prior ? (live ? prior.reportedSig : prior.shadowReportedSig) : null,
			lastReportedAt: prior ? (live ? prior.lastReportedAt : prior.shadowLastReportedAt) : null,
			notificationCount: prior ? (live ? prior.notificationCount : prior.shadowNotificationCount) : 0,
		});
	});
	return summarizeResult(source, mode, policy, items);
}

function recordOne(
	store: Store,
	ctx: { source: string; mode: ItemMode; policy: ResolvedReportedPolicy; now: number },
	raw: ReportedCandidate,
): ReportedEvaluation {
	const c = normalizeCandidate(raw);
	const live = ctx.mode === "live";
	const prior = store.items.get(ctx.source, c.key);
	const priorSig = prior ? (live ? prior.reportedSig : prior.shadowReportedSig) : null;
	const payload: Record<string, unknown> = {
		...(prior?.payload ?? {}),
		...(c.summary ? { summary: c.summary } : {}),
		...(c.meta ? { meta: c.meta } : {}),
		policy: ctx.policy.name,
		updatedAt: new Date(ctx.now).toISOString(),
	};
	const res = store.items.observe({
		source: ctx.source,
		kind: REPORT_KIND,
		dedupKey: c.key,
		mode: ctx.mode,
		subject: c.subject,
		payload,
		repeat: ctx.policy.repeat,
		contentSig: c.sig,
		rearmOnChange: ctx.policy.rearmOnChange,
		now: ctx.now,
	});
	return buildEvaluation(c, ctx.mode, res, {
		priorSig,
		lastReportedAt: live ? res.item.lastReportedAt : res.item.shadowLastReportedAt,
		notificationCount: live ? res.item.notificationCount : res.item.shadowNotificationCount,
	});
}

/** Atomic post-delivery commit: records reported candidates through `store.items.observe()`. */
export function recordReported(
	store: Store,
	input: ReportedBatchInput & { resolveAbsent?: boolean },
): RecordReportedResult {
	const ctx = resolveBatchContext(input);
	return store.tx(() => {
		const items = input.candidates.map((raw) => recordOne(store, ctx, raw));
		const resolvedAbsent = input.resolveAbsent
			? store.items
					.resolveAbsent(
						ctx.source,
						REPORT_KIND,
						items.map((i) => i.key),
						ctx.now,
					)
					.map((i) => i.dedupKey)
			: [];
		return { ...summarizeResult(ctx.source, ctx.mode, ctx.policy, items), recorded: items.length, resolvedAbsent };
	});
}

export function ackReported(
	store: Store,
	input: { source: string; key: string; note?: string; now?: number },
): ReportedRecord | undefined {
	const source = canonicalReportSource(input.source);
	const key = validateReportedKey(input.key);
	const note = cleanReportedText("note", input.note, MAX_NOTE);
	const now = input.now ?? Date.now();
	const updated = store.items.acknowledge(source, key, now, {
		ackedAt: new Date(now).toISOString(),
		...(note ? { note } : {}),
	});
	return updated ? toReportedRecord(updated) : undefined;
}

function toReportedRecord(item: Item): ReportedRecord {
	const p = item.payload as { summary?: unknown; note?: unknown };
	return {
		source: item.source,
		key: item.dedupKey,
		status: item.status,
		mode: item.mode,
		summary: typeof p.summary === "string" ? p.summary : "",
		subject: item.subject,
		reportedSig: item.reportedSig,
		shadowReportedSig: item.shadowReportedSig,
		lastReportedAt: item.lastReportedAt,
		shadowLastReportedAt: item.shadowLastReportedAt,
		notificationCount: item.notificationCount,
		shadowNotificationCount: item.shadowNotificationCount,
		nextNotificationAt: item.nextNotificationAt,
		firstSeen: item.firstSeen,
		lastSeen: item.lastSeen,
		...(typeof p.note === "string" ? { note: p.note } : {}),
	};
}

export function listReported(
	store: Store,
	filter: {
		source?: string;
		subject?: Subject;
		sinceMs?: number;
		includeResolved?: boolean;
		now?: number;
	} = {},
): ReportedRecord[] {
	const now = filter.now ?? Date.now();
	const source = filter.source ? canonicalReportSource(filter.source) : undefined;
	const cutoff = filter.sinceMs !== undefined ? now - filter.sinceMs : undefined;
	return store.items
		.list({
			...(source ? { source } : {}),
			kind: REPORT_KIND,
			...(filter.includeResolved ? {} : { status: ["triggered", "acknowledged"] }),
			...(filter.subject ? { subject: filter.subject } : {}),
		})
		.filter((i) => i.source.startsWith(REPORT_SOURCE_PREFIX))
		.filter(
			(i) => cutoff === undefined || Math.max(i.lastReportedAt ?? 0, i.shadowLastReportedAt ?? 0, i.lastSeen) >= cutoff,
		)
		.map(toReportedRecord);
}
