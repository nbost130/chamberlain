/** A 401 or 403 from the ticket endpoint is an auth refusal. Anything else is a failed session, and a refusal already in force stays one. */
import { expect, test } from "bun:test";
import type { AdapterEnv, WatchSink } from "../../core/adapter/adapter.ts";
import { RpcDisconnected, TicketRefused } from "./rpc.ts";
import { reportSessionFailure } from "./session-failure.ts";
import { T3Link } from "./watch.ts";

const env = { conf: "conf", readPrivate: () => "fake-token", alarm: () => {} } as unknown as AdapterEnv;

function sinkOf() {
	const connections: { up: boolean; info?: { authRefused?: boolean; lastError?: string } }[] = [];
	const logs: { event: string; data?: Record<string, unknown> }[] = [];
	const sink: WatchSink = {
		event() {},
		connected: (up, info) => connections.push({ up, ...(info ? { info } : {}) }),
		log: (event, data) => logs.push({ event, ...(data ? { data } : {}) }),
	};
	return { sink, connections, logs };
}

async function drive(status: number) {
	const server = Bun.serve({
		port: 0,
		fetch(req) {
			const path = new URL(req.url).pathname;
			if (path === "/api/auth/websocket-ticket") return new Response("secret-body", { status });
			return new Response("no", { status: 404 });
		},
	});
	const ac = new AbortController();
	const got = sinkOf();
	const link = new T3Link(env, {
		name: "laptop",
		adapter: "t3",
		origin: server.url.origin,
		tokenFile: "read-token",
	});
	link.sessionExpiries = () => [];
	const done = link.watch(
		{
			...got.sink,
			log: (event, data) => {
				got.sink.log(event, data);
				ac.abort();
			},
		},
		ac.signal,
	);
	try {
		await done;
	} finally {
		await server.stop(true);
	}
	return got;
}

test("401 and 403 are auth-refused, and the response body is not logged", async () => {
	for (const status of [401, 403] as const) {
		const got = await drive(status);
		expect(got.logs.map((l) => l.event)).toEqual(["auth-refused"]);
		expect(got.logs[0]!.data).toEqual({ server: "laptop", error: `HTTP ${status}` });
		expect(JSON.stringify(got.logs)).not.toContain("secret-body");
		expect(got.connections).toEqual([{ up: false, info: { authRefused: true, lastError: `ticket ${status}` } }]);
	}
});

test("a 500 and an unreachable origin stay session errors, with no auth refusal", async () => {
	const refused = await drive(500);
	expect(refused.logs.map((l) => l.event)).toEqual(["session-error"]);
	expect(refused.connections).toEqual([]);
	expect(String(refused.logs[0]!.data?.error)).not.toContain("secret-body");

	const probe = Bun.serve({ port: 0, fetch: () => new Response("no") });
	const origin = probe.url.origin;
	await probe.stop(true);
	const ac = new AbortController();
	const got = sinkOf();
	const link = new T3Link(env, { name: "laptop", adapter: "t3", origin, tokenFile: "read-token" });
	link.sessionExpiries = () => [];
	await link.watch(
		{
			...got.sink,
			log: (event, data) => {
				got.sink.log(event, data);
				ac.abort();
			},
		},
		ac.signal,
	);
	expect(got.logs.map((l) => l.event)).toEqual(["session-error"]);
	expect(got.connections).toEqual([]);
});

test("a refusal stays a refusal when the next attempt cannot reach the server", () => {
	const got = sinkOf();
	const kept = reportSessionFailure(got.sink, "laptop", Error("connect ECONNREFUSED 127.0.0.1:9"), 401);
	expect(kept).toBe(401);
	expect(got.connections).toEqual([{ up: false, info: { authRefused: true, lastError: "ticket 401" } }]);
	expect(got.logs).toEqual([{ event: "auth-refused", data: { server: "laptop", error: "HTTP 401" } }]);
	const cleared = sinkOf();
	expect(reportSessionFailure(cleared.sink, "laptop", new TicketRefused(500), undefined)).toBeUndefined();
	expect(cleared.connections).toEqual([]);
	expect(cleared.logs[0]!.event).toBe("session-error");
	const accepted = sinkOf();
	expect(reportSessionFailure(accepted.sink, "laptop", new RpcDisconnected("ws error"), 401)).toBeUndefined();
	expect(accepted.connections).toEqual([{ up: false }]);
	expect(accepted.logs[0]!.event).toBe("session-error");
});

/** Runs `watch` until `done` is true. The ticket endpoint answers once per attempt. `"open"` accepts the ticket and closes the socket. */
async function watchAttempts(statusFor: (n: number) => number | "open", doneWhen: (events: string[]) => boolean) {
	let n = 0;
	const server = Bun.serve({
		port: 0,
		fetch(req, srv) {
			const path = new URL(req.url).pathname;
			if (path === "/ws") return srv.upgrade(req) ? undefined : new Response("no", { status: 400 });
			if (path !== "/api/auth/websocket-ticket") return new Response("no", { status: 404 });
			n += 1;
			const status = statusFor(n);
			if (status === "open") return Response.json({ ticket: "fake-ticket" });
			return new Response("secret-body", { status });
		},
		websocket: {
			open(ws) {
				ws.close();
			},
			message() {},
			close() {},
		},
	});
	const ac = new AbortController();
	const got = sinkOf();
	const link = new T3Link(env, {
		name: "laptop",
		adapter: "t3",
		origin: server.url.origin,
		tokenFile: "read-token",
	});
	link.sessionExpiries = () => [];
	const events = () =>
		got.logs.filter((l) => l.event === "auth-refused" || l.event === "session-error").map((l) => l.event);
	const done = link.watch(
		{
			...got.sink,
			log: (event, data) => {
				got.sink.log(event, data);
				const seen = events();
				if (doneWhen(seen) || seen.length >= 2) ac.abort();
			},
		},
		ac.signal,
	);
	try {
		await done;
	} finally {
		await server.stop(true);
	}
	return { events: events(), connections: got.connections };
}

test("a 401 stays a refusal on the next attempt until a session connects", async () => {
	const got = await watchAttempts(
		(n) => (n === 1 ? 401 : 500),
		(events) => events.length >= 2,
	);
	expect(got.events).toEqual(["auth-refused", "auth-refused"]);
	expect(got.connections.every((c) => c.info?.authRefused === true && c.info.lastError === "ticket 401")).toBe(true);
});

test("a session that connects clears the refusal, so the following failure is a session error", async () => {
	const got = await watchAttempts(
		(n) => (n === 1 ? "open" : 500),
		(events) => events.includes("session-error"),
	);
	expect(got.connections.some((c) => c.up)).toBe(true);
	expect(got.events).toEqual(["session-error"]);
});
