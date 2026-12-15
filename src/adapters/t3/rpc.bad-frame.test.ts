/** A frame the client cannot read, or a handler that throws, fails that one client and never the process. */
import { afterEach, describe, expect, test } from "bun:test";
import type { WatchSink } from "../../core/adapter/adapter.ts";
import { connect, Rpc } from "./rpc.ts";
import { T3Link } from "./watch.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups.splice(0)) c();
});

/** A T3 stand-in whose shell stream answers the n-th subscription (from 0) with `frame(n, requestId)`. */
function fakeT3(frame: (n: number, id: string) => string) {
	let n = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req, srv) {
			const url = new URL(req.url);
			if (url.pathname === "/api/auth/websocket-ticket") return Response.json({ ticket: "tkt" });
			if (url.pathname === "/ws" && srv.upgrade(req)) return undefined;
			return new Response("no", { status: 404 });
		},
		websocket: {
			message(ws, raw) {
				const m = JSON.parse(String(raw)) as { _tag: string; id?: string; tag?: string };
				if (m._tag === "Request" && m.tag === "orchestration.subscribeShell") ws.send(frame(n++, String(m.id)));
			},
		},
	});
	cleanups.push(() => server.stop(true));
	return `http://127.0.0.1:${server.port}`;
}

const snapshot = (id: string) =>
	JSON.stringify({
		_tag: "Chunk",
		requestId: id,
		values: [{ kind: "snapshot", snapshot: { snapshotSequence: 1, threads: [{ id: "th-1", status: "idle" }] } }],
	});

/** Runs a T3Link watcher against `origin` until `sink.event` has been called `want` times (or 10 s pass), and returns what it logged. */
async function watchUntil(origin: string, want: number, onEvent: (n: number) => void = () => {}) {
	const ac = new AbortController();
	const logs: { event: string; data?: Record<string, unknown> }[] = [];
	let events = 0;
	const sink: WatchSink = {
		event: () => {
			onEvent(events++);
			if (events >= want) ac.abort();
		},
		connected: () => {},
		log: (event, data) => logs.push({ event, data }),
	};
	const env = { conf: "/nonexistent", readPrivate: () => "tok", alarm: () => {} } as never;
	const link = new T3Link(env, { name: "fake", adapter: "t3", origin, tokenFile: "read-token" } as never);
	const deadline = setTimeout(() => ac.abort(), 10_000);
	await link.watch(sink, ac.signal);
	clearTimeout(deadline);
	return { logs, events };
}

describe("a bad frame fails one client, not the daemon", () => {
	test("text that is not JSON: the waiting call is rejected, the socket closes, and the fault is kept", async () => {
		const origin = fakeT3(() => "not json");
		const rpc = await connect(origin, "tok");
		const call = rpc.call("orchestration.subscribeShell", {});
		await expect(call).rejects.toThrow("malformed RPC response");
		await rpc.closed;
		expect(rpc.fault?.message).toBe("malformed RPC response");
		expect(rpc.pending.size).toBe(0);
	});

	test("the watcher logs a session-error for the bad frame, reconnects, and reads the next snapshot", async () => {
		const origin = fakeT3((n, id) => (n === 0 ? "{oops" : snapshot(id)));
		const { logs, events } = await watchUntil(origin, 1);
		expect(events).toBe(1);
		const err = logs.find((l) => l.event === "session-error");
		expect(String(err?.data?.error)).toBe("malformed RPC response");
		expect(logs.filter((l) => l.event === "connected")).toHaveLength(2);
	});

	test("a handler that throws fails the client the same way, and the watcher reconnects", async () => {
		const origin = fakeT3((_n, id) => snapshot(id));
		const { logs, events } = await watchUntil(origin, 2, (n) => {
			if (n === 0) throw Error("handler blew up");
		});
		expect(events).toBe(2);
		const err = logs.find((l) => l.event === "session-error");
		expect(String(err?.data?.error)).toBe("RPC handler failed (Error)");
	});

	test("a frame dispatched to the socket's listener does not throw out of it", async () => {
		const ws = new EventTarget() as EventTarget & { send(s: string): void; close(): void };
		ws.send = () => {};
		ws.close = () => ws.dispatchEvent(new Event("close"));
		const rpc = new Rpc(ws as unknown as WebSocket, Promise.resolve());
		const call = rpc.call("x", {}).catch((e: Error) => e.message);
		for (const frame of ["null", "[null]"]) expect(() => rpc.receive(frame)).not.toThrow();
		expect(rpc.fault).toBeUndefined();
		expect(() => rpc.receive("not json")).not.toThrow();
		expect(await call).toBe("malformed RPC response");
		rpc.fail();
	});
});
