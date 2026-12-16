import { describe, expect, test } from "bun:test";
import { redactUrlFields, redactUrls } from "./redact.ts";

describe("redactUrls", () => {
	test("replaces a scheme:// run with <url>", () => {
		expect(redactUrls("failed https://hooks.example.test/abc XYZ")).toBe("failed <url> XYZ");
	});
	test("replaces a percent-encoded URL run", () => {
		expect(redactUrls("got https%3A%2F%2Fhooks.example.test%2Fsecret")).toBe("got <url>");
	});
	test("leaves text with no URL alone", () => {
		expect(redactUrls("connection refused")).toBe("connection refused");
	});
});

describe("redactUrlFields", () => {
	test("redacts string fields and leaves others alone", () => {
		expect(
			redactUrlFields({
				error: "at https://hooks.example.test/x",
				attempt: 1,
				ok: false,
			}),
		).toEqual({ error: "at <url>", attempt: 1, ok: false });
	});

	test("redacts strings at any depth: arrays and nested plain objects", () => {
		expect(
			redactUrlFields({
				urls: ["https://a.example.test/t=1", 2, null],
				nested: { deeper: { url: "see http://b.example.test/x", n: 3, on: true, none: null } },
			}),
		).toEqual({
			urls: ["<url>", 2, null],
			nested: { deeper: { url: "see <url>", n: 3, on: true, none: null } },
		});
	});

	test("an Error becomes its redacted text, keeping its code; a fetch error's path never survives", () => {
		const fetchErr = Object.assign(new TypeError("Unable to connect to https://h.example.test/?token=SECRET"), {
			code: "ConnectionRefused",
			path: "https://h.example.test/?token=SECRET",
		});
		const out = redactUrlFields({ error: fetchErr, plain: Error("no reason given"), list: [Error("x https://z/q")] });
		expect(out).toEqual({
			error: "TypeError: Unable to connect to <url> (ConnectionRefused)",
			plain: "Error: no reason given",
			list: ["Error: x <url>"],
		});
		expect(JSON.stringify(out)).not.toContain("SECRET");
	});

	test("never throws: a cycle, a deep chain, a throwing getter or toJSON, a Date and a URL object", () => {
		const cyc: Record<string, unknown> = { s: "http://c.example.test/" };
		cyc.self = cyc;
		let deep: Record<string, unknown> = { s: "http://d.example.test/" };
		for (let i = 0; i < 50; i++) deep = { next: deep };
		const getter = Object.defineProperty({}, "boom", {
			enumerable: true,
			get() {
				throw Error("https://e.example.test/");
			},
		});
		const out = redactUrlFields({
			cyc,
			deep,
			getter,
			badJson: { toJSON: () => JSON.parse("{") },
			when: new Date(0),
			where: new URL("https://f.example.test/?token=SECRET"),
			fn: undefined,
		});
		expect(out.cyc).toEqual({ s: "<url>", self: "[cycle]" });
		expect(JSON.stringify(out.deep)).toContain("[too deep]");
		expect(out.getter).toBe("[unreadable]");
		expect(out.badJson).toBe("[unreadable]");
		expect(out.when).toBe("1970-01-01T00:00:00.000Z");
		expect(out.where).toBe("<url>");
		expect(JSON.stringify(out)).not.toContain("example.test");
	});

	test("a shared object seen twice (not a cycle) is redacted both times", () => {
		const shared = { u: "http://g.example.test/" };
		expect(redactUrlFields({ a: shared, b: [shared] })).toEqual({ a: { u: "<url>" }, b: [{ u: "<url>" }] });
	});
});
