/**
 * Parked no-mistakes runs on another machine: one read-only `sqlite3` query of that machine's state.sqlite over key-based ssh.
 * Nothing here writes, answers a gate or stops a run; the query is the only thing sent.
 * A host that cannot be read throws (the source is then in error, and its items keep their state). A single run that cannot be
 * read is a finding of its own, so it neither hides the others nor passes for a clear one.
 */
import type { Finding, ItemSource } from "../items/source.ts";
import { exec, shellQuote } from "../sweep/sweep.ts";
import { type AxiParkedRun, isParkedGateStatus } from "./axi-parse.ts";
import { PREPARE_PR, PREPARE_PR_HOSTS, type PreparePrConfig, type PreparePrHost } from "./config.ts";
import { type PreparePrLink, preparePrFindings } from "./findings.ts";
import { OTHER_GATE_WAKE_MS, PREPARE_PR_REMINDER_MS } from "./thresholds.ts";

const SSH = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5"];
/** The whole read, connection included. The process group is killed at the deadline (spawn-bounded.ts). */
const READ_TIMEOUT_MS = 15_000;

export type RemoteDeps = {
	/** The `sshHost` of the server with this name, from the `servers` list. */
	sshHostOf: (host: string) => string | undefined;
	links: () => readonly PreparePrLink[];
	now: () => number;
	/** Test seam: runs ssh. */
	run?: typeof exec;
};

const sqlText = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * Pure: the query for one repo. It prints one JSON object a line: `{repo, known: 1}` when the host knows the path, then each running
 * run of that repository (every checkout sharing its upstream_url) that is parked. `reopened`: the CI monitor has called an agent to
 * repair the run, and the run now waits at a step before CI.
 */
function parkedRunsSql(repo: number, path: string): string {
	const upstream = `SELECT upstream_url FROM repos WHERE working_path = ${sqlText(path)}`;
	return `SELECT json_object('repo', ${repo}, 'known', 1) FROM (${upstream});
SELECT json_object('repo', ${repo}, 'id', CAST(r.id AS TEXT), 'branch', CAST(r.branch AS TEXT), 'head', CAST(r.head_sha AS TEXT),
  'pr', CAST(r.pr_url AS TEXT), 'since', CAST(r.awaiting_agent_since AS TEXT), 'updated', CAST(r.updated_at AS TEXT),
  'step', CAST(s.step_name AS TEXT), 'status', CAST(s.status AS TEXT),
  'reopened', s.step_order < (SELECT c.step_order FROM step_results c WHERE c.run_id = r.id AND c.step_name = 'ci')
    AND EXISTS (SELECT 1 FROM agent_invocations i WHERE i.run_id = r.id AND i.step_name = 'ci'))
FROM runs r JOIN repos p ON p.id = r.repo_id
LEFT JOIN step_results s ON s.id = (SELECT g.id FROM step_results g
  WHERE g.run_id = r.id AND g.status IN ('awaiting_approval', 'fix_review') ORDER BY g.step_order LIMIT 1)
WHERE r.status = 'running' AND p.upstream_url IN (${upstream}) AND (r.awaiting_agent_since IS NOT NULL OR s.id IS NOT NULL)
ORDER BY r.awaiting_agent_since;
`;
}

/** Pure: a path for the remote shell, quoted, with a leading `~/` left for that shell to expand. */
const remotePath = (p: string) => (p.startsWith("~/") ? `~/${shellQuote(p.slice(2))}` : shellQuote(p));

type Row = Record<string, unknown>;

function parseRow(line: string): Row {
	try {
		const row: unknown = JSON.parse(line);
		if (row && typeof row === "object" && !Array.isArray(row)) return row as Row;
	} catch {
		/* EMPTY_CATCH_OK: an empty row reads as a run without an id, which is reported. */
	}
	return {};
}

async function readRows(host: PreparePrHost, target: string, deps: RemoteDeps): Promise<Row[]> {
	const command = `sqlite3 -batch -bail -init /dev/null -cmd '.timeout 3000' -list -noheader -readonly ${remotePath(host.stateDb)}`;
	const sql = host.repos.map((r, i) => parkedRunsSql(i, r.path)).join("");
	const out = await (deps.run ?? exec)("/usr/bin/ssh", [...SSH, "--", target, command], sql, READ_TIMEOUT_MS);
	const rows = out
		.split("\n")
		.filter((l) => l.trim())
		.map(parseRow);
	for (const [i, r] of host.repos.entries())
		if (!rows.some((x) => x.repo === i && x.known === 1)) throw Error(`its state.sqlite has no repo at ${r.path}`);
	return rows.filter((x) => x.known !== 1);
}

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** A stored time as epoch ms (no-mistakes keeps seconds), or null when it is not one. */
function epochMs(v: unknown): number | null {
	const n = Number(text(v) || Number.NaN);
	if (!Number.isFinite(n) || n <= 0) return null;
	return n < 1e12 ? n * 1000 : n;
}

/** Pure: a row as the parked run the findings are made from. Throws on the first thing missing. */
function parkedRun(row: Row, nowMs: number): AxiParkedRun {
	const need = (key: string): string => {
		const v = text(row[key]);
		if (!v) throw Error(`no ${key}`);
		return v;
	};
	const since = epochMs(row.since);
	if (since === null) throw Error("no time it was parked");
	const gateStatus = need("status");
	if (!isParkedGateStatus(gateStatus)) throw Error(`unknown gate status ${gateStatus}`);
	return {
		runId: need("id"),
		branch: need("branch"),
		status: "running",
		head: need("head").slice(0, 8),
		gateStep: need("step"),
		gateStatus,
		parkedMs: Math.max(0, nowMs - since),
	};
}

/** Pure: a run whose row cannot be read. One that changed in the last 15 minutes may only be between two writes, so it waits. */
function unreadableFinding(label: string, row: Row, nowMs: number, error: string): Finding[] {
	const changed = Math.max(epochMs(row.since) ?? 0, epochMs(row.updated) ?? 0);
	if (nowMs - changed <= OTHER_GATE_WAKE_MS) return [];
	const id = text(row.id);
	return [
		{
			dedupKey: `prepare-pr:unreadable:${id || "unknown"}`,
			text: `${label} runId ${id || "unknown"} may be parked, but its record could not be read (${error}); PR ${text(row.pr) || "none"}`,
			repeatIntervalMs: PREPARE_PR_REMINDER_MS,
			...(id ? { subject: { kind: "run", id } } : {}),
		},
	];
}

/** Pure: what one row reports: a run parked past its threshold, a run that cannot be read, or nothing yet. */
function rowFindings(label: string, row: Row, nowMs: number, links: readonly PreparePrLink[]): Finding[] {
	let run: AxiParkedRun;
	try {
		run = parkedRun(row, nowMs);
	} catch (e) {
		return unreadableFinding(label, row, nowMs, (e as Error).message);
	}
	const thread = links.find((l) => l.runId === run.runId)?.threadId;
	const more = [
		`PR ${text(row.pr) || "none yet"}`,
		...(thread ? [`thread ${thread}`] : []),
		...(row.reopened === 1 ? ["reopened by the CI monitor; its agent has probably finished"] : []),
	];
	return preparePrFindings({ repo: label, runs: [run], nowMs }).map((f) => ({
		...f,
		text: [f.text, ...more].join("; "),
		repeatIntervalMs: PREPARE_PR_REMINDER_MS,
	}));
}

const couldNotCheck = (host: string, error: string) => `could not check ${host} for parked no-mistakes runs: ${error}`;

/** Source `check:prepare-pr@<host>`: the runs parked on one other host. Its mode is the host's own. */
function hostSource(host: PreparePrHost, target: string, deps: RemoteDeps): ItemSource {
	return {
		name: `check:${PREPARE_PR}@${host.name}`,
		mode: host.mode,
		onError: (error) => couldNotCheck(host.name, error),
		run: async () => {
			const rows = await readRows(host, target, deps);
			const links = deps.links();
			const label = (row: Row) => `${host.repos[Number(row.repo ?? 0)]?.name ?? "unknown"}@${host.name}`;
			return rows.flatMap((row) => rowFindings(label(row), row, deps.now(), links));
		},
	};
}

/**
 * The sources of `sweep.preparePr.hosts`: one a host, and `check:prepare-pr-hosts` for the entries no host can be read from. That one is
 * always live, whatever the hosts' modes: a mistake in the config that only shadow recorded would read as a clear host. It runs with
 * nothing to tell too, so a mistake that was mended is cleared.
 */
export function preparePrHostSources(cfg: PreparePrConfig, deps: RemoteDeps): ItemSource[] {
	const problems = [...cfg.hostProblems];
	const sources: ItemSource[] = [];
	for (const h of cfg.hosts) {
		const target = deps.sshHostOf(h.name);
		if (target) sources.push(hostSource(h, target, deps));
		else problems.push({ host: h.name, error: "the servers list has no server of that name with an sshHost" });
	}
	const mistakes: ItemSource = {
		name: `check:${PREPARE_PR_HOSTS}`,
		run: async () =>
			problems.map((p) => ({
				dedupKey: `prepare-pr:hosts:${p.host}:${p.error}`,
				text: couldNotCheck(p.host, p.error),
			})),
	};
	return [mistakes, ...sources];
}
