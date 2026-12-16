/** A T3 server that stops answering (a half-open connection, a hung handshake, one lost reply) never holds the watcher. */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { type AddressInfo, createServer, type Socket } from "node:net";
import type { WatchSink } from "../../core/adapter/adapter.ts";
import { connect } from "./rpc.ts";
import { T3Link } from "./watch.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups.splice(0)) c();
});

/** Serves the ticket, then on /ws answers the upgrade (or not) and never sends another byte, a closing handshake included. */
async function silentT3({ upgrades, ticketMs = 0 }: { upgrades: boolean; ticketMs?: number }) {
	const open = new Set<Socket>();
	let sockets = 0;
	let tickets = 0;
	let frames = 0;
	const server = createServer((socket) => {
		socket.on("error", () => {});
		socket.once("data", (raw) => {
			const request = String(raw);
			if (!request.startsWith("GET /ws")) {
				const body = JSON.stringify({ ticket: "tkt" });
				tickets++;
				const head = `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ${body.length}`;
				setTimeout(() => socket.end(`${head}\r\n\r\n${body}`), ticketMs);
				return;
			}
			sockets++;
			open.add(socket);
			socket.on("close", () => open.delete(socket));
			if (!upgrades) return;
			socket.on("data", () => frames++);
			const key = /sec-websocket-key: (.*)\r/i.exec(request)?.[1];
			const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
			socket.write(
				`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
			);
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	cleanups.push(() => {
		for (const socket of open) socket.destroy();
		server.close();
	});
	return {
		origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		open,
		sockets: () => sockets,
		tickets: () => tickets,
		frames: () => frames,
	};
}

/** Every /ws socket the peer holds is closed within 2 s. */
async function allClosed(peer: { open: Set<Socket> }) {
	for (let i = 0; i < 100 && peer.open.size; i++) await Bun.sleep(20);
	expect(peer.open.size).toBe(0);
}

const env = { conf: "/nonexistent", readPrivate: () => "tok", alarm: () => {} } as never;
const server = (origin: string) => ({ name: "fake", adapter: "t3", origin, tokenFile: "read-token" }) as never;

test("a silent peer is dropped by the dead-socket check without waiting for it to answer a close", async () => {
	const { origin } = await silentT3({ upgrades: true });
	const rpc = await connect(origin, "tok");
	const call = rpc.call("orchestration.subscribeShell", {}).catch((e: Error) => e.message);
	rpc.last = 0;
	const ended = await Promise.race([rpc.closed.then(() => "closed"), Bun.sleep(9_000).then(() => "still waiting")]);
	expect(ended).toBe("closed");
	expect(await call).toBe("socket closed");
}, 15_000);

test("a handshake nobody answers is rejected and its socket is not left open", async () => {
	const peer = await silentT3({ upgrades: false });
	await expect(connect(peer.origin, "tok", undefined, 100)).rejects.toThrow("ws handshake timed out");
	await allClosed(peer);
});

test("the watcher gives up on a connect that hangs and tries again", async () => {
	const peer = await silentT3({ upgrades: false });
	const ac = new AbortController();
	const errors: unknown[] = [];
	const sink: WatchSink = {
		event: () => {},
		connected: () => {},
		log: (event, data) => {
			if (event === "session-error") errors.push(data?.error);
			if (errors.length === 2) ac.abort();
		},
	};
	const giveUp = setTimeout(() => ac.abort(), 10_000);
	await Promise.race([
		new T3Link(env, server(peer.origin), { connectMs: 200, projectionMs: 200 }).watch(sink, ac.signal),
		Bun.sleep(11_000),
	]);
	clearTimeout(giveUp);
	expect(errors).toEqual(["connect timed out after 200 ms", "connect timed out after 200 ms"]);
	expect(peer.sockets()).toBe(2);
	// Each attempt is dropped at its deadline, not at the longer handshake limit behind it.
	await allClosed(peer);
}, 15_000);

test("a projection read nobody answers fails at its deadline on a live socket, and leaves nothing pending", async () => {
	const { origin } = await silentT3({ upgrades: true });
	const t3 = new T3Link(env, server(origin), { connectMs: 5_000, projectionMs: 50 });
	const rpc = await connect(origin, "tok");
	t3.rpc = rpc;
	const why = "projection read timed out after 50 ms";
	await expect(t3.inspector.lastMessage("th-1", "run-1")).rejects.toThrow(why);
	expect(await t3.inspector.waiting("th-1")).toEqual({ ok: false, reason: why });
	expect(rpc.pending.size).toBe(0);
	rpc.drop();
	await rpc.closed;
});

describe("stopping the watcher ends it at once", () => {
	async function stopped(peer: Awaited<ReturnType<typeof silentT3>>, when: () => boolean) {
		const ac = new AbortController();
		const events: string[] = [];
		const sink: WatchSink = { event: () => {}, connected: (up) => events.push(String(up)), log: (e) => events.push(e) };
		const done = new T3Link(env, server(peer.origin)).watch(sink, ac.signal).then(() => "stopped");
		for (let i = 0; i < 250 && !when(); i++) await Bun.sleep(10);
		expect(when()).toBe(true);
		ac.abort();
		expect(await Promise.race([done, Bun.sleep(2_000).then(() => "hung")])).toBe("stopped");
		await allClosed(peer);
		return events;
	}
	test("while the ticket is still out", async () => {
		const peer = await silentT3({ upgrades: true, ticketMs: 300 });
		expect(await stopped(peer, () => peer.tickets() === 1)).toEqual([]);
		expect(peer.sockets()).toBe(0);
	});
	test("while the handshake is still out", async () => {
		const peer = await silentT3({ upgrades: false });
		expect(await stopped(peer, () => peer.sockets() === 1)).toEqual([]);
	});
	test("while connected to a peer that went silent", async () => {
		const peer = await silentT3({ upgrades: true });
		const events = await stopped(peer, () => peer.frames() > 0);
		expect(events).toContain("disconnected");
	});
});
