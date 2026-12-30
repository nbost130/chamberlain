import { describe, expect, test } from "bun:test";
import { PR_BATCH_DEFAULTS, parsePrBatch } from "./config.ts";

describe("parsePrBatch", () => {
	test("defaults when omitted: off, shadow, 20 minutes, batch of 10", () => {
		expect(parsePrBatch(undefined)).toEqual({ ...PR_BATCH_DEFAULTS, repos: [] });
	});
	test("repos may be owner/name strings or objects with a per-repo batch size", () => {
		const c = parsePrBatch({
			enabled: true,
			repos: ["acme/app", { repo: "acme/lib", batchSize: 4 }],
		});
		expect(c.repos).toEqual([
			{ repo: "acme/app", batchSize: 10 },
			{ repo: "acme/lib", batchSize: 4 },
		]);
		expect(c.mode).toBe("shadow");
	});
	test("refuses unknown keys, bad repos and a bad rollup pattern", () => {
		expect(() => parsePrBatch({ loud: true })).toThrow("unknown key");
		expect(() => parsePrBatch({ repos: ["nopath"] })).toThrow("owner/name");
		expect(() => parsePrBatch({ rollupTitle: "(" })).toThrow("regular expression");
		expect(() => parsePrBatch({ mode: "loud" })).toThrow("mode");
		expect(() => parsePrBatch({ intervalMinutes: 0 })).toThrow("intervalMinutes");
	});
});
