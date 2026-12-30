import { describe, expect, test } from "bun:test";
import { PR_BATCH_DEFAULTS, parsePrBatch } from "./config.ts";

describe("parsePrBatch", () => {
	test("defaults when omitted: off, shadow, 20 minutes, batch of 10", () => {
		expect(parsePrBatch(undefined)).toEqual({ ...PR_BATCH_DEFAULTS, repos: [] });
	});
	test("repos are owner/name strings", () => {
		const c = parsePrBatch({
			enabled: true,
			repos: ["acme/app", "acme/lib"],
		});
		expect(c.repos).toEqual(["acme/app", "acme/lib"]);
		expect(c.mode).toBe("shadow");
		expect(c.batchSize).toBe(10);
	});
	test("refuses unknown keys, object repos, duplicates, enabled with no repos, and bad modes", () => {
		expect(() => parsePrBatch({ loud: true })).toThrow("unknown key");
		expect(() => parsePrBatch({ rollupTitle: "^Rollup" })).toThrow("unknown key");
		expect(() => parsePrBatch({ repos: ["nopath"] })).toThrow("owner/name");
		expect(() => parsePrBatch({ repos: [{ repo: "acme/lib", batchSize: 4 }] })).toThrow("owner/name");
		expect(() => parsePrBatch({ repos: ["acme/app", "acme/app"] })).toThrow("listed twice");
		expect(() => parsePrBatch({ enabled: true })).toThrow("enabled needs repos");
		expect(() => parsePrBatch({ mode: "loud" })).toThrow("mode");
		expect(() => parsePrBatch({ intervalMinutes: 0 })).toThrow("intervalMinutes");
	});
});
