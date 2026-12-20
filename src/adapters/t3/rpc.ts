/** Minimal Effect-RPC client over T3 /ws. */
import { within } from "../../core/within.ts";

/** A thread as the shell stream carries it: the fields the adapter reads, and whatever else T3 sends. */
export type ShellThreadRecord = {
	id?: string;
	projectId?: string;
	title?: string;
	status?: string | null;
	archivedAt?: string | null;
	settledAt?: string | null;
	snoozedUntil?: string | null;
	pendingRuntimeRequest?: { id?: unknown; blocking?: boolean } | null;
	lineage?: { parentThreadId?: string | null } | null;
	[field: string]: unknown;
};
/** One value of a stream chunk. Only the shell stream (`orchestration.subscribeShell`) is read, so this is its shape. */
export type StreamValue = {
	kind?: string;
	sequence?: number;
	thread?: ShellThreadRecord;
	/** Carried by a `snapshot` frame; read only after `kind` says so. */
	snapshot: {
		snapshotSequence?: number;
		threads?: ShellThreadRecord[];
		archivedThreads?: ShellThreadRecord[];
		projects?: unknown[];
		olderSettled?: unknown;
		partial?: boolean;
		complete?: boolean;
		truncated?: boolean;
		hasMore?: boolean;
		nextCursor?: unknown;
	};
};
export const isPartialShell = (s: StreamValue["snapshot"]): boolean =>
	s.partial === true ||
	s.complete === false ||
	s.truncated === true ||
	s.hasMore === true ||
	(s.nextCursor !== undefined && s.nextCursor !== null);
/** A message from the server: a chunk of stream values, the end of a call, or a protocol failure. */
type RpcMessage = {
	_tag?: string;
	requestId?: unknown;
	values?: StreamValue[];
	exit?: { _tag?: string; value?: unknown };
};

/** T3 answered a call with a failure. `exit` is the answer as it came (the parsed `Exit`), for a caller that must read its structure; the message holds only a bounded piece of it. */
export class RpcFailure extends Error {
	constructor(
		message: string,
		readonly exit?: unknown,
	) {
		super(message);
	}
}
export class RpcDisconnected extends Error {}
export class TicketRefused extends Error {
	constructor(readonly status: number) {
		super(`ticket refused (HTTP ${status})`);
	}
}

/** Ends a socket now, with no closing handshake: its close event fires at once. Bun's `terminate` is not in the DOM type. */
const drop = (ws: WebSocket) => (ws as WebSocket & { terminate(): void }).terminate();

// ---- minimal Effect-RPC client over /ws -------------------------------------------------------
export class Rpc {
	next = 100;
	pending = new Map<
		string,
		{ resolve: (v: unknown) => void; reject: (e: Error) => void; onChunk?: (v: StreamValue) => void }
	>();
	last = Date.now();
	pinger: ReturnType<typeof setInterval>;
	constructor(
		public ws: WebSocket,
		public closed: Promise<void>,
	) {
		ws.addEventListener("message", (ev) => this.receive(String(ev.data)));
		// A closed socket ends its client: the pinger stops and waiting calls fail, so nothing outlives the socket.
		ws.addEventListener("close", () => this.fail());
		this.pinger = setInterval(() => {
			try {
				// A peer that went silent never answers a close, so `close()` would wait on it with no close event: drop the socket.
				if (Date.now() - this.last > 20000) drop(ws);
				else ws.send(JSON.stringify({ _tag: "Ping" }));
			} catch {
				this.fail();
			}
		}, 5000);
	}
	/** Why this client gave up on its socket (a frame it could not read, or a handler that threw), if it did. */
	fault: Error | undefined;
	/** Ends this client over a frame it could not use: the reason is kept, waiting calls fail with it, the socket closes. */
	private giveUp(why: string) {
		this.fault = Error(why);
		this.fail(this.fault);
		this.ws.close();
	}
	receive(data: string) {
		this.last = Date.now();
		let messages: RpcMessage[];
		try {
			messages = ([] as RpcMessage[]).concat(JSON.parse(data));
		} catch {
			// Parsing exceptions can quote the frame. Fail the pending calls without exposing it.
			this.giveUp("malformed RPC response");
			return;
		}
		// A throw from a handler is in the socket's listener, and on Bun that ends the process: it fails this one client instead.
		try {
			for (const m of messages) {
				if (m && typeof m === "object") this.handle(m);
			}
		} catch (e) {
			this.giveUp(`RPC handler failed (${e instanceof Error ? e.name : "throw"})`);
		}
	}
	private handle(m: RpcMessage) {
		const p = this.pending.get(String(m.requestId));
		if (m._tag === "Chunk" && p) {
			for (const v of m.values ?? []) p.onChunk?.(v);
			this.ws.send(JSON.stringify({ _tag: "Ack", requestId: m.requestId }));
		} else if (m._tag === "Exit" && p) {
			this.pending.delete(String(m.requestId));
			if (m.exit?._tag === "Success") p.resolve(m.exit.value);
			else if (m.exit?._tag === "Failure")
				p.reject(new RpcFailure(`rpc failure: ${JSON.stringify(m.exit).slice(0, 20000)}`, m.exit));
			else p.reject(Error("unexpected RPC response"));
		} else if (m._tag === "Defect" || m._tag === "ClientProtocolError") this.ws.close();
	}
	call(tag: string, payload: unknown, onChunk?: (v: StreamValue) => void) {
		const id = String(this.next++);
		return new Promise<unknown>((resolve, reject) => {
			this.pending.set(id, { resolve, reject, onChunk });
			this.ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
		});
	}
	/** One call. With a deadline, a call that outlives it rejects and is forgotten, so an unanswered one leaves nothing behind on a live socket. */
	request(tag: string, payload: unknown, deadline?: { ms: number; what: string }) {
		const id = String(this.next);
		const answer = this.call(tag, payload);
		if (!deadline) return answer;
		return within(answer, deadline.ms, deadline.what).finally(() => this.pending.delete(id));
	}
	/** Ends the socket now, whether or not the peer still answers. */
	drop() {
		drop(this.ws);
	}
	fail(error: Error = new RpcDisconnected("socket closed")) {
		for (const p of this.pending.values()) p.reject(error);
		this.pending.clear();
		clearInterval(this.pinger);
	}
}

/** Resolves when `ws` opens. A handshake that fails, outlives `ms` or is aborted rejects, and its socket is dropped: no caller holds it yet. */
async function opened(ws: WebSocket, ms: number, signal?: AbortSignal): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort = () => {};
	try {
		await new Promise<void>((res, rej) => {
			timer = setTimeout(() => rej(new RpcDisconnected("ws handshake timed out")), ms);
			onAbort = () => rej(new RpcDisconnected("connect aborted"));
			signal?.addEventListener("abort", onAbort, { once: true });
			ws.addEventListener("open", () => res());
			ws.addEventListener("error", () => rej(new RpcDisconnected("ws error")));
		});
	} catch (e) {
		drop(ws);
		throw e;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

/** Open an authenticated socket (ticket from a bearer token) and return the client. An abort of `signal` ends the attempt, whichever step it is at. */
export async function connect(origin: string, token: string, signal?: AbortSignal, handshakeMs = 15_000): Promise<Rpc> {
	const endpoint = new URL("/api/auth/websocket-ticket", origin);
	const t = await fetch(endpoint, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}` },
		signal: AbortSignal.any([AbortSignal.timeout(10000), ...(signal ? [signal] : [])]),
	});
	if (!t.ok) throw new TicketRefused(t.status);
	const { ticket } = (await t.json()) as { ticket: string };
	signal?.throwIfAborted();
	const url = new URL("/ws", origin);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	url.searchParams.set("orchestrationProtocol", "2");
	url.searchParams.set("wsTicket", ticket);
	const ws = new WebSocket(url.href);
	let done!: () => void;
	const closed = new Promise<void>((r) => (done = r));
	await opened(ws, handshakeMs, signal);
	ws.addEventListener("close", done);
	return new Rpc(ws, closed);
}

/**
 * One fresh, whole read of a T3 server's threads over a socket of its own: subscribe to the shell stream with no resume
 * point, take the first snapshot, and close. Rejects when the stream ends first, errors, or says nothing within `ms`.
 * Resolves only with a snapshot that carries a thread list, so a short or empty answer is a failure, never "no threads"; one that
 * marks itself partial (`partial`, `complete: false`, `truncated`, `hasMore`, a `nextCursor`) rejects.
 */
export function shellSnapshot(
	rpc: Rpc,
	ms = 15000,
): Promise<{ threads: ShellThreadRecord[]; projects?: readonly unknown[] }> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			reject(Error("snapshot timed out"));
			rpc.ws.close();
		}, ms);
		rpc
			.call("orchestration.subscribeShell", {}, (v) => {
				const threads = v?.snapshot?.threads;
				if (v?.kind === "snapshot" && Array.isArray(threads)) {
					clearTimeout(timer);
					// A snapshot that says it is not whole is refused, never read as "these are all the threads".
					if (isPartialShell(v.snapshot)) reject(Error("partial snapshot"));
					else resolve({ threads, ...(Array.isArray(v.snapshot.projects) ? { projects: v.snapshot.projects } : {}) });
					rpc.ws.close();
				}
			})
			.then(() => reject(Error("stream ended before a snapshot")), reject)
			.finally(() => clearTimeout(timer));
	});
}
export async function fetchShellSnapshot(
	origin: string,
	token: string,
	ms = 15000,
): Promise<{ threads: ShellThreadRecord[]; projects?: readonly unknown[] }> {
	const rpc = await connect(origin, token);
	try {
		return await shellSnapshot(rpc, ms);
	} finally {
		rpc.ws.close();
		rpc.fail();
	}
}
