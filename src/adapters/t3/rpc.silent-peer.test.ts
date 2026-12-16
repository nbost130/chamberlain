/** A T3 server that stops answering (a half-open connection, a hung handshake, one lost reply) never holds the watcher. */
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { type AddressInfo, createServer, type Socket } from "node:net";
import type { WatchSink } from "../../core/adapter/adapter.ts";
import { link } from "../../testing/adapters-t3-watch-fixtures.ts";
import { connect } from "./rpc.ts";
import { T3Link } from "./watch.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups.splice(0)) c();
});

/** Serves the ticket, then on /ws answers the upgrade (or not) and never sends another byte, a closing handshake included. */
async function silentT3(upgrades: boolean) {
	const open = new Set<Socket>();
	let sockets = 0;
	const server = createServer((socket) => {
		socket.on("error", () => {});
		socket.once("data", (raw) => {
			const request = String(raw);
			if (!request.startsWith("GET /ws")) {
				const body = JSON.stringify({ ticket: "tkt" });
				socket.end(
					`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
				);
				return;
			}
			sockets++;
			open.add(socket);
			socket.on("close", () => open.delete(socket));
			if (!upgrades) return;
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
	};
}

test("a silent peer is dropped by the dead-socket check without waiting for it to answer a close", async () => {
	const { origin } = await silentT3(true);
	const rpc = await connect(origin, "tok");
	const call = rpc.call("orchestration.subscribeShell", {}).catch((e: Error) => e.message);
	rpc.last = 0;
	const ended = await Promise.race([rpc.closed.then(() => "closed"), Bun.sleep(9_000).then(() => "still waiting")]);
	expect(ended).toBe("closed");
	expect(await call).toBe("socket closed");
}, 15_000);

test("a handshake nobody answers is rejected and its socket is not left open", async () => {
	const peer = await silentT3(false);
	await expect(connect(peer.origin, "tok", 100)).rejects.toThrow("ws handshake timed out");
	for (let i = 0; i < 100 && peer.open.size; i++) await Bun.sleep(20);
	expect(peer.open.size).toBe(0);
});

test("the watcher gives up on a connect that hangs and tries again", async () => {
	const peer = await silentT3(false);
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
	const env = { conf: "/nonexistent", readPrivate: () => "tok", alarm: () => {} } as never;
	const server = { name: "fake", adapter: "t3", origin: peer.origin, tokenFile: "read-token" } as never;
	const giveUp = setTimeout(() => ac.abort(), 10_000);
	await Promise.race([
		new T3Link(env, server, { connectMs: 200, projectionMs: 200 }).watch(sink, ac.signal),
		Bun.sleep(11_000),
	]);
	clearTimeout(giveUp);
	expect(errors).toEqual(["connect timed out after 200 ms", "connect timed out after 200 ms"]);
	expect(peer.sockets()).toBe(2);
}, 15_000);

test("a projection read nobody answers fails at its deadline, on every read path", async () => {
	const hung = link(() => new Promise(() => {}), { connectMs: 50, projectionMs: 50 });
	await expect(hung.inspector.lastMessage("th-1", "run-1")).rejects.toThrow("projection read timed out after 50 ms");
	expect(await hung.inspector.waiting("th-1")).toEqual({
		ok: false,
		reason: "projection read timed out after 50 ms",
	});
});
