/** Policy resolution, validation, and duration parsing for the cross-tick "already reported" ledger. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NOTIFY_ONCE, repeatAtIntervals, repeatEvery } from "../items/notification.ts";
import { looksSecret } from "../obs/scrub.ts";
import type { RepeatPolicy, Subject } from "../store/store.ts";

export const REPORT_SOURCE_PREFIX = "report:";
export const REPORT_KIND = "report";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const DEFAULT_ESCALATING_INTERVALS_MS: readonly number[] = [1 * DAY_MS, 3 * DAY_MS, 7 * DAY_MS];
const DEFAULT_ESCALATING_MAX = 4;

export type ReportedPolicyPreset = "escalating" | "on-change" | "daily" | "once";

export type ReportedPolicyConfig = {
	preset?: ReportedPolicyPreset;
	intervals?: readonly (string | number)[];
	maxNotifications?: number;
	onChangeOnly?: boolean;
	rearmOnChange?: boolean;
};

export type ResolvedReportedPolicy = {
	name: string;
	repeat: RepeatPolicy;
	rearmOnChange: boolean;
};

export type ReportedPolicyFile = {
	default?: ReportedPolicyConfig;
	sources?: Record<string, ReportedPolicyConfig>;
};

export type ReportedCandidate = {
	key: string;
	sig: string;
	summary?: string;
	subject?: Subject;
	meta?: Record<string, unknown>;
};

const SOURCE_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@#+-]{0,159}$/;
const SIG_RE = /^[A-Za-z0-9._:/=>,+-]{1,128}$/;
const MAX_SUMMARY = 280;
const DURATION_MULT: Record<string, number> = {
	ms: 1,
	s: 1_000,
	m: 60_000,
	h: HOUR_MS,
	d: DAY_MS,
	w: 7 * DAY_MS,
};

export function parseDurationMs(raw: string | number): number {
	if (typeof raw === "number") {
		if (!Number.isFinite(raw) || raw <= 0) throw Error(`reported: invalid duration ms ${raw}`);
		return Math.round(raw);
	}
	const m = raw
		.trim()
		.toLowerCase()
		.match(/^(\d+)(ms|s|m|h|d|w)$/);
	if (!m) throw Error(`reported: invalid duration "${raw}" (expected e.g. 24h, 3d, 7d, 30m)`);
	const n = Number(m[1]);
	if (!Number.isFinite(n) || n <= 0) throw Error(`reported: duration must be positive: "${raw}"`);
	return n * (DURATION_MULT[m[2] as string] as number);
}

export function canonicalReportSource(raw: string): string {
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed || looksSecret(trimmed)) throw Error("reported: source is empty or credential-shaped");
	const full = trimmed.startsWith(REPORT_SOURCE_PREFIX) ? trimmed : `${REPORT_SOURCE_PREFIX}${trimmed}`;
	const tail = full.slice(REPORT_SOURCE_PREFIX.length);
	if (!tail || !SOURCE_RE.test(tail)) {
		throw Error(`reported: invalid source "${raw}" (use lowercase letters, digits, ., _, :, -)`);
	}
	return full;
}

export function validateReportedKey(raw: string): string {
	const key = raw.trim();
	if (!key || key !== raw || !KEY_RE.test(key) || looksSecret(key)) {
		throw Error(`reported: invalid or credential-shaped key "${raw.slice(0, 40)}"`);
	}
	return key;
}

function validateReportedSig(raw: string): string {
	const sig = raw.trim();
	if (!sig || !SIG_RE.test(sig) || looksSecret(sig)) {
		throw Error("reported: invalid or credential-shaped content signature");
	}
	return sig;
}

export function cleanReportedText(label: string, raw: string | undefined, max: number): string | undefined {
	if (raw === undefined) return undefined;
	const s = raw.replace(/\s+/g, " ").trim();
	if (!s) return undefined;
	if (looksSecret(s)) throw Error(`reported: ${label} holds credential-shaped text and was refused`);
	return s.slice(0, max);
}

function validateSubjectPair(kind: string | undefined, id: string | undefined): Subject {
	const k = kind?.trim();
	const v = id?.trim();
	if (!k || !v || looksSecret(k) || looksSecret(v)) throw Error("reported: invalid subject");
	return { kind: k, id: v };
}

export function parseSubject(raw: string | Subject | undefined): Subject | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw === "object") return validateSubjectPair(raw.kind, raw.id);
	const idx = raw.indexOf(":");
	if (idx <= 0 || idx === raw.length - 1) throw Error(`reported: subject must be <kind>:<id>, got "${raw}"`);
	return validateSubjectPair(raw.slice(0, idx), raw.slice(idx + 1));
}

export function normalizeCandidate(c: ReportedCandidate) {
	return {
		key: validateReportedKey(c.key),
		sig: validateReportedSig(c.sig),
		summary: cleanReportedText("summary", c.summary, MAX_SUMMARY),
		subject: parseSubject(c.subject),
		meta: c.meta,
	};
}

export function loadReportedPolicies(confDir?: string): ReportedPolicyFile {
	if (!confDir) return {};
	const path = join(confDir, "reported-policies.json");
	if (!existsSync(path)) return {};
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as ReportedPolicyFile) : {};
	} catch {
		return {};
	}
}

function resolveEscalating(merged: ReportedPolicyConfig): ResolvedReportedPolicy {
	const custom = Boolean(merged.intervals?.length);
	const intervalsMs = custom
		? (merged.intervals as readonly (string | number)[]).map(parseDurationMs)
		: [...DEFAULT_ESCALATING_INTERVALS_MS];
	const max = merged.maxNotifications ?? (custom ? intervalsMs.length + 1 : DEFAULT_ESCALATING_MAX);
	if (!Number.isFinite(max) && max !== Number.POSITIVE_INFINITY) {
		throw Error(`reported: invalid maxNotifications ${max}`);
	}
	return {
		name: custom ? "custom" : "escalating",
		repeat: repeatAtIntervals(intervalsMs, max),
		rearmOnChange: merged.rearmOnChange ?? true,
	};
}

export function resolveReportedPolicy(
	source: string,
	override: ReportedPolicyConfig = {},
	fileConfig: ReportedPolicyFile = {},
): ResolvedReportedPolicy {
	const shortName = source.startsWith(REPORT_SOURCE_PREFIX) ? source.slice(REPORT_SOURCE_PREFIX.length) : source;
	const fromFile = fileConfig.sources?.[source] ?? fileConfig.sources?.[shortName] ?? {};
	const merged: ReportedPolicyConfig = { ...(fileConfig.default ?? {}), ...fromFile, ...override };
	if (merged.onChangeOnly === true || merged.preset === "on-change") {
		return { name: "on-change", repeat: NOTIFY_ONCE, rearmOnChange: merged.rearmOnChange ?? true };
	}
	if (merged.preset === "once") {
		return { name: "once", repeat: NOTIFY_ONCE, rearmOnChange: merged.rearmOnChange ?? false };
	}
	if (merged.preset === "daily") {
		const intervalMs = merged.intervals?.length ? parseDurationMs(merged.intervals[0] as string | number) : DAY_MS;
		return {
			name: "daily",
			repeat: repeatEvery(intervalMs, merged.maxNotifications ?? Number.POSITIVE_INFINITY),
			rearmOnChange: merged.rearmOnChange ?? true,
		};
	}
	return resolveEscalating(merged);
}
