/**
 * What the webhook transport tells the relay. Every outcome is one counted attempt; a network failure is a fixed error
 * class, never the exception text (which may name the webhook URL).
 */
import { describe, expect, test } from "bun:test";
import { type AddressInfo, createServer } from "node:net";
import { postWebhook } from "./wake.ts";

const answer = (status: number) => (async () => new Response(null, { status })) as unknown as typeof fetch;

describe("postWebhook", () => {
	test("redirects cannot move a verified wake to another destination", async () => {
		let received = 0;
		const other = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: () => {
				received++;
				return new Response(null, { status: 202 });
			},
		});
		const source = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.redirect(other.url, 307) });
		try {
			expect((await postWebhook(source.url.href, "id", "private test content")).ok).toBe(false);
			expect(received).toBe(0);
		} finally {
			source.stop(true);
			other.stop(true);
		}
	});
	test("a 2xx is accepted", async () => {
		expect(await postWebhook("http://h/x", "id", "m", answer(202))).toEqual({ ok: true, status: 202 });
	});
	test("any other HTTP answer is not accepted, and says its status", async () => {
		expect(await postWebhook("http://h/x", "id", "m", answer(500))).toEqual({ ok: false, status: 500 });
	});
	test("an answer that proves the wake was not taken says so, and still counts as an attempt; one that does not is left in doubt", async () => {
		for (const status of [400, 401, 403, 404, 410, 413, 429, 503])
			expect(await postWebhook("http://h/x", "id", "m", answer(status))).toEqual({
				ok: false,
				status,
				unsent: true,
				counted: true,
			});
		for (const status of [408, 409, 500, 502, 504])
			expect(await postWebhook("http://h/x", "id", "m", answer(status))).toEqual({ ok: false, status });
	});
	test("a connection that was never made sent nothing; one lost after it was made may have", async () => {
		const failing = (code: string) =>
			(async () => {
				throw Object.assign(new Error("x"), { code });
			}) as unknown as typeof fetch;
		for (const code of ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"])
			expect(await postWebhook("http://h/x", "id", "m", failing(code))).toEqual({
				ok: false,
				error: `network:${code}`,
				unsent: true,
				counted: true,
			});
		for (const code of ["ECONNRESET", "EPIPE", "ETIMEDOUT"])
			expect(await postWebhook("http://h/x", "id", "m", failing(code))).toEqual({
				ok: false,
				error: `network:${code}`,
			});
	});
	test("a receiver that takes the whole request and then dies is in doubt, on a kept connection too", async () => {
		let requests = 0;
		const server = createServer((c) => {
			c.on("error", () => {});
			c.on("data", () => {
				if (++requests === 1) return void c.write("HTTP/1.1 202 Accepted\r\ncontent-length: 0\r\n\r\n");
				server.close();
				c.destroy();
			});
		});
		await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
		expect((await postWebhook(url, "first", "m")).ok).toBe(true);
		const res = await postWebhook(url, "second", "m");
		expect(requests).toBe(2);
		expect(res.ok).toBe(false);
		expect(res.unsent).toBeUndefined();
	});
	test("a network failure is a fixed class, never thrown", async () => {
		expect(
			await postWebhook("http://h/x", "id", "m", (async () => {
				throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
			}) as unknown as typeof fetch),
		).toMatchObject({ ok: false, error: "network:ECONNREFUSED" });
	});
	test("a TimeoutError is timeout; an AbortError is aborted", async () => {
		expect(
			await postWebhook("http://h/x", "id", "m", (async () => {
				throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
			}) as unknown as typeof fetch),
		).toEqual({ ok: false, error: "timeout" });
		expect(
			await postWebhook("http://h/x", "id", "m", (async () => {
				throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
			}) as unknown as typeof fetch),
		).toEqual({ ok: false, error: "aborted" });
	});
	test("it posts the delivery id and the message as JSON", async () => {
		let body: unknown;
		await postWebhook("http://h/x", "the-id", "the text", (async (_u: string, init: RequestInit) => {
			body = JSON.parse(String(init.body));
			return new Response(null, { status: 200 });
		}) as unknown as typeof fetch);
		expect(body).toEqual({ deliveryId: "the-id", message: "the text" });
	});
});
