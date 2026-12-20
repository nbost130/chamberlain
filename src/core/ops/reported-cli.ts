/** Cross-tick "already reported" CLI (`chamberlain reported`). */
import { readFileSync } from "node:fs";
import { CONF, selfCommand } from "../config/config.ts";
import { startup } from "../config/migrate.ts";
import { defaultStore } from "../store/default-store.ts";
import type { ItemMode, Store } from "../store/store.ts";
import {
	ackReported,
	checkReported,
	listReported,
	loadReportedPolicies,
	parseDurationMs,
	parseSubject,
	type ReportedCandidate,
	type ReportedPolicyConfig,
	type ReportedPolicyPreset,
	type ReportedRecord,
	recordReported,
} from "./reported.ts";

function formatReportedLine(r: ReportedRecord): string {
	const ts = r.lastReportedAt ?? r.shadowLastReportedAt ?? r.lastSeen;
	const iso = `${new Date(ts).toISOString().slice(0, 16)}Z`;
	const sig = r.reportedSig ?? r.shadowReportedSig ?? "-";
	const count = r.mode === "shadow" ? `shadow=${r.shadowNotificationCount}` : `count=${r.notificationCount}`;
	const parts = [r.source, r.key, r.status, count, `sig=${sig.slice(0, 12)}`, `at=${iso}`];
	if (r.summary) parts.push(r.summary);
	return parts.join(" | ");
}

type CliOut = { exit: number; out?: string; err?: string };

const usage = (): string => {
	const cmd = selfCommand("reported");
	return [
		`usage: ${cmd} check  --source <src> [--policy escalating|on-change|daily|once] [--intervals 24h,72h,7d] [--max N] [--on-change-only] [--mode shadow|live] [--key <k> --sig <s>] [--json]`,
		`       ${cmd} record --source <src> [--policy ...] [--mode shadow|live] [--resolve-absent] [--key <k> --sig <s>] [--json]`,
		`       ${cmd} ack    --source <src> --key <k> [--note "<text>"] [--json]`,
		`       ${cmd} list   [--source <src>] [--subject <kind:id>] [--since 24h] [--all] [--json]`,
	].join("\n");
};

type ParsedFlags = {
	source?: string;
	policy?: ReportedPolicyPreset;
	intervals?: string[];
	max?: number;
	onChangeOnly?: boolean;
	rearmOnChange?: boolean;
	mode?: ItemMode;
	resolveAbsent?: boolean;
	key?: string;
	sig?: string;
	summary?: string;
	subject?: string;
	note?: string;
	since?: string;
	all?: boolean;
	json?: boolean;
};

const VALID_POLICIES = new Set<string>(["escalating", "on-change", "daily", "once"]);
const VALID_MODES = new Set<string>(["live", "shadow", "silenced"]);

const VALUE_FLAGS: Record<string, (f: ParsedFlags, v: string) => void> = {
	"--source": (f, v) => {
		f.source = v;
	},
	"--policy": (f, v) => {
		if (!VALID_POLICIES.has(v)) throw Error(`reported: invalid --policy "${v}"`);
		f.policy = v as ReportedPolicyPreset;
	},
	"--intervals": (f, v) => {
		f.intervals = v
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
	},
	"--max": (f, v) => {
		const n = Number(v);
		if (!Number.isInteger(n) || n < 1) throw Error("reported: --max requires a positive integer");
		f.max = n;
	},
	"--mode": (f, v) => {
		if (!VALID_MODES.has(v)) throw Error(`reported: invalid --mode "${v}"`);
		f.mode = v as ItemMode;
	},
	"--key": (f, v) => {
		f.key = v;
	},
	"--sig": (f, v) => {
		f.sig = v;
	},
	"--summary": (f, v) => {
		f.summary = v;
	},
	"--subject": (f, v) => {
		f.subject = v;
	},
	"--note": (f, v) => {
		f.note = v;
	},
	"--since": (f, v) => {
		f.since = v;
	},
};

const BOOL_FLAGS: Record<string, (f: ParsedFlags) => void> = {
	"--on-change-only": (f) => {
		f.onChangeOnly = true;
	},
	"--no-rearm-on-change": (f) => {
		f.rearmOnChange = false;
	},
	"--rearm-on-change": (f) => {
		f.rearmOnChange = true;
	},
	"--resolve-absent": (f) => {
		f.resolveAbsent = true;
	},
	"--all": (f) => {
		f.all = true;
	},
	"--json": (f) => {
		f.json = true;
	},
};

function parseFlags(args: string[]): ParsedFlags {
	const f: ParsedFlags = {};
	for (let i = 0; i < args.length; i++) {
		const a = args[i] as string;
		const boolFn = BOOL_FLAGS[a];
		if (boolFn) {
			boolFn(f);
			continue;
		}
		const valFn = VALUE_FLAGS[a];
		if (!valFn) throw Error(`reported: unknown argument "${a}"`);
		const v = args[++i];
		if (v === undefined) throw Error(`reported: ${a} requires a value`);
		valFn(f, v);
	}
	return f;
}

function policyConfigFromFlags(f: ParsedFlags): ReportedPolicyConfig {
	return {
		...(f.policy ? { preset: f.policy } : {}),
		...(f.intervals?.length ? { intervals: f.intervals } : {}),
		...(f.max !== undefined ? { maxNotifications: f.max } : {}),
		...(f.onChangeOnly ? { onChangeOnly: true } : {}),
		...(f.rearmOnChange !== undefined ? { rearmOnChange: f.rearmOnChange } : {}),
	};
}

function parseCandidatesJson(raw: string): ReportedCandidate[] {
	const trimmed = raw.trim();
	if (!trimmed) return [];
	const parsed = JSON.parse(trimmed) as unknown;
	if (Array.isArray(parsed)) return parsed as ReportedCandidate[];
	if (parsed && typeof parsed === "object" && Array.isArray((parsed as { candidates?: unknown }).candidates)) {
		return (parsed as { candidates: ReportedCandidate[] }).candidates;
	}
	throw Error("reported: stdin must be a JSON array of {key, sig, summary?, subject?}");
}

function candidatesFromInput(f: ParsedFlags, stdinText?: string): ReportedCandidate[] {
	if (f.key === undefined && f.sig === undefined) {
		return parseCandidatesJson(stdinText !== undefined ? stdinText : readFileSync(0, "utf8"));
	}
	if (!f.key || !f.sig) throw Error("reported: --key and --sig must be provided together");
	return [
		{
			key: f.key,
			sig: f.sig,
			...(f.summary ? { summary: f.summary } : {}),
			...(f.subject ? { subject: parseSubject(f.subject) } : {}),
		},
	];
}

type LocalCtx = { store: Store; f: ParsedFlags; now: number; confDir?: string; stdin?: string };

function runCheck({ store, f, now, confDir, stdin }: LocalCtx): CliOut {
	if (!f.source) return { exit: 2, err: "reported check: --source is required" };
	const res = checkReported(store, {
		source: f.source,
		candidates: candidatesFromInput(f, stdin),
		mode: f.mode,
		policy: policyConfigFromFlags(f),
		policyFile: loadReportedPolicies(confDir),
		now,
	});
	if (f.json) return { exit: 0, out: JSON.stringify(res) };
	const lines = res.items.map((i) => `${i.action.toUpperCase()}  ${i.key}  (${i.reason})  sig=${i.sig.slice(0, 12)}`);
	return { exit: 0, out: lines.length ? lines.join("\n") : "no candidates" };
}

function runRecord({ store, f, now, confDir, stdin }: LocalCtx): CliOut {
	if (!f.source) return { exit: 2, err: "reported record: --source is required" };
	const res = recordReported(store, {
		source: f.source,
		candidates: candidatesFromInput(f, stdin),
		mode: f.mode,
		policy: policyConfigFromFlags(f),
		policyFile: loadReportedPolicies(confDir),
		resolveAbsent: f.resolveAbsent,
		now,
	});
	if (f.json) return { exit: 0, out: JSON.stringify(res) };
	const resolved = res.resolvedAbsent.length ? `, ${res.resolvedAbsent.length} resolved-absent` : "";
	return {
		exit: 0,
		out: `recorded ${res.recorded} (${res.report.length} report, ${res.suppress.length} suppress${resolved})`,
	};
}

function runAck({ store, f, now }: LocalCtx): CliOut {
	if (!f.source || !f.key) return { exit: 2, err: "reported ack: --source and --key are required" };
	const item = ackReported(store, { source: f.source, key: f.key, note: f.note, now });
	if (f.json) return { exit: item ? 0 : 1, out: JSON.stringify({ ok: Boolean(item), item: item ?? null }) };
	return item
		? { exit: 0, out: `acknowledged ${item.source} ${item.key}` }
		: { exit: 1, err: `reported ack: no open item ${f.source} ${f.key}` };
}

function runList({ store, f, now }: LocalCtx): CliOut {
	const rows = listReported(store, {
		source: f.source,
		subject: f.subject ? parseSubject(f.subject) : undefined,
		sinceMs: f.since ? parseDurationMs(f.since) : undefined,
		includeResolved: f.all,
		now,
	});
	if (f.json) return { exit: 0, out: JSON.stringify(rows) };
	return { exit: 0, out: rows.length ? rows.map(formatReportedLine).join("\n") : "none" };
}

const LOCAL_HANDLERS: Record<string, (ctx: LocalCtx) => CliOut> = {
	check: runCheck,
	record: runRecord,
	ack: runAck,
	list: runList,
};

/** Run `reported` against a local Store (seam for unit tests and CLI `main`). */
export function runReported(
	store: Store,
	argv: string[],
	opts: { now?: number; confDir?: string; stdin?: string } = {},
): CliOut {
	const [sub, ...rest] = argv;
	if (!sub || sub === "help" || sub === "--help" || sub === "-h") return { exit: sub ? 0 : 2, out: usage() };
	const handler = LOCAL_HANDLERS[sub];
	if (!handler) return { exit: 2, err: usage() };
	try {
		return handler({
			store,
			f: parseFlags(rest),
			now: opts.now ?? Date.now(),
			confDir: opts.confDir,
			stdin: opts.stdin,
		});
	} catch (e) {
		return { exit: 2, err: e instanceof Error ? e.message : String(e) };
	}
}

export async function main(argv: string[] = process.argv.slice(2)) {
	startup();
	const { exit, out, err } = runReported(defaultStore(), argv, { confDir: CONF });
	if (out !== undefined) process.stdout.write(`${out}\n`);
	if (err !== undefined) process.stderr.write(`${err}\n`);
	process.exit(exit);
}

if (import.meta.main) await main();
