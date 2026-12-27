/**
 * T3's thread, as the core reads it: the shell stream's raw thread record turned into a ThreadState, and T3's names
 * for the kinds of waiting item turned into the core's.
 */
import type { ThreadState, WatchSink } from "../../core/adapter/adapter.ts";
import type { WaitKind } from "../../core/adapter/adapter-waiting.ts";
import { fetchShellSnapshot, isPartialShell, type Rpc, type StreamValue } from "./rpc.ts";

type RawPr = { number?: unknown; snapshot?: { state?: unknown } | null } | null;
type RawTask = { taskId?: unknown } | null;
type Raw = {
	id?: unknown;
	title?: unknown;
	status?: unknown;
	snoozedUntil?: string | null;
	lineage?: { parentThreadId?: string | null } | null;
	pendingRuntimeRequest?: { id?: unknown } | null;
	settledAt?: unknown;
	unsettledAt?: unknown;
	archivedAt?: unknown;
	blockedOnThreadWait?: unknown;
	pullRequests?: RawPr[];
	worktreePath?: unknown;
	pendingBackgroundTasks?: unknown;
	latestRunId?: unknown;
	projectId?: unknown;
	[field: string]: unknown;
};
const prState = (p: RawPr | undefined) => String(p?.snapshot?.state ?? "").toLowerCase();

/** T3 names the machine-pairing card differently across versions; every variant is a link request. */
export const normalizeWaitKind = (type: string): string => (/link/i.test(type) ? "link_request" : type);
/** Whether a turn item's type is one of the kinds of waiting item the core knows. */
export const isWaitKind = (type: string): type is WaitKind =>
	["user_input_request", "approval_request", "secret_request", "link_request"].includes(normalizeWaitKind(type));

/** Pure: a timestamp field that is set: a string that parses as a date. Anything else (`{}`, `true`, a number, junk text) is not. */
const isStamp = (v: unknown): boolean => typeof v === "string" && Number.isFinite(Date.parse(v));

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const parseTimestamp = (v: unknown): number => (typeof v === "string" && ISO_TIMESTAMP.test(v) ? Date.parse(v) : NaN);

/** T3 keeps the previous unset timestamp after a thread is settled again. */
export function isThreadSettled(settledAt: unknown, unsettledAt: unknown): boolean {
	const settled = parseTimestamp(settledAt);
	const unsettled = parseTimestamp(unsettledAt);
	return Number.isFinite(settled) && (!Number.isFinite(unsettled) || settled >= unsettled);
}

/** Applies one `orchestration.subscribeShell` value via `emit` and `projects`, returning the updated sequence and snapshot sync state. */
export function applyShellValue(
	v: {
		kind?: string;
		sequence?: number;
		thread?: Raw;
		snapshot?: Partial<StreamValue["snapshot"]>;
	},
	seq: number | undefined,
	projects: Map<string, string>,
	emit: (thread: ThreadState) => void,
): { seq: number | undefined; synced?: boolean } {
	if (v.kind === "snapshot" && v.snapshot) {
		recordProjectNames(v.snapshot.projects, projects);
		if (Array.isArray(v.snapshot.threads)) for (const th of v.snapshot.threads) emit(toState(th, undefined, projects));
		const synced = !isPartialShell(v.snapshot) && Array.isArray(v.snapshot.threads);
		return { seq: v.snapshot.snapshotSequence ?? seq, synced };
	}
	if (v.kind === "thread.updated" && v.thread) {
		emit(toState(v.thread, undefined, projects));
		return { seq: typeof v.sequence === "number" ? v.sequence : seq };
	}
	return { seq };
}

/** Subscribes `conn` to `orchestration.subscribeShell` and refreshes snapshot state on resumed reconnects. */
export function subscribeShellStream(o: {
	conn: Rpc;
	origin: string;
	token: string;
	afterSequence: number | undefined;
	projects: Map<string, string>;
	sink: WatchSink;
	signal: AbortSignal;
	isCurrent: () => boolean;
}): () => number | undefined {
	let seq = o.afterSequence;
	let streamSynced = false;
	o.conn
		.call("orchestration.subscribeShell", seq === undefined ? {} : { afterSequence: seq }, (v) => {
			const res = applyShellValue(v, seq, o.projects, (thread) => o.sink.event({ kind: "state", thread }));
			seq = res.seq;
			if (res.synced !== undefined) {
				streamSynced = res.synced;
				o.sink.synced?.(res.synced);
			}
		})
		.then(
			() => o.conn.ws.close(),
			() => o.conn.ws.close(),
		);
	if (o.afterSequence !== undefined)
		void resyncShellReconnect({
			origin: o.origin,
			token: o.token,
			projects: o.projects,
			active: () => o.isCurrent() && !o.signal.aborted && !streamSynced,
			emit: (thread) => o.sink.event({ kind: "state", thread }),
			onSynced: () => o.sink.synced?.(true),
		});
	return () => seq;
}

/** Refreshes thread states after a resumed reconnect (`afterSequence`), since a resumed stream may send no snapshot. */
async function resyncShellReconnect(o: {
	origin: string;
	token: string;
	projects: Map<string, string>;
	active: () => boolean;
	emit: (thread: ThreadState) => void;
	onSynced: () => void;
}): Promise<void> {
	try {
		const snap = await fetchShellSnapshot(o.origin, o.token);
		if (!o.active()) return;
		recordProjectNames(snap.projects, o.projects);
		for (const th of snap.threads) o.emit(toState(th, undefined, o.projects));
		o.onSynced();
	} catch {
		// EMPTY_CATCH_OK: fail closed — watcher stays unsynced until a complete snapshot succeeds.
	}
}

/** Records id -> title entries from T3's shell snapshot project list into `out`. */
function recordProjectNames(projects: readonly unknown[] | undefined, out: Map<string, string>): void {
	for (const p of projects ?? []) {
		if (typeof p !== "object" || p === null) continue;
		const { id, title } = p as { id?: unknown; title?: unknown };
		if (typeof id === "string" && typeof title === "string" && title.trim()) out.set(id, title.trim());
	}
}

function projectFields(t: Raw, projectNames?: ReadonlyMap<string, string>): Pick<ThreadState, "projectId" | "project"> {
	if (typeof t.projectId !== "string" || !t.projectId.trim()) return {};
	const projectId = t.projectId.trim();
	const project = projectNames?.get(projectId);
	return { projectId, ...(project ? { project } : {}) };
}

export function toState(t: Raw, now = Date.now(), projectNames?: ReadonlyMap<string, string>): ThreadState {
	const snoozedUntil = t.snoozedUntil ? Date.parse(t.snoozedUntil) : 0;
	return {
		id: String(t.id),
		title: String(t.title ?? ""),
		status: String(t.status ?? "idle"),
		parentThreadId: t.lineage?.parentThreadId ?? null,
		pendingRequestId: t.pendingRuntimeRequest?.id ? String(t.pendingRuntimeRequest.id) : null,
		settled: isThreadSettled(t.settledAt, t.unsettledAt),
		// Archived only on a real timestamp: `archivedAt: {}` is not one. Nothing closes a card hold on it either way (card-hold.ts).
		archived: isStamp(t.archivedAt),
		snoozed: snoozedUntil > now,
		blockedOnThreadWait: Boolean(t.blockedOnThreadWait),
		// branchPullRequest carries no state, so the linked list is the only source for it.
		openPrs: [
			...new Set((t.pullRequests ?? []).filter((p) => prState(p) === "open").map((p) => Number(p?.number))),
		] as number[],
		worktreePath: t.worktreePath ? String(t.worktreePath) : null,
		linkedPrDone: (t.pullRequests ?? []).some((p) => ["merged", "closed"].includes(prState(p))),
		backgroundTasks: Array.isArray(t.pendingBackgroundTasks) ? t.pendingBackgroundTasks.length : 0,
		backgroundWork: Array.isArray(t.pendingBackgroundTasks)
			? (t.pendingBackgroundTasks as RawTask[]).filter((x) => !String(x?.taskId).startsWith("pull-request-watch:"))
					.length
			: 0,
		latestRunId: t.latestRunId ? String(t.latestRunId) : null,
		...projectFields(t, projectNames),
	};
}
