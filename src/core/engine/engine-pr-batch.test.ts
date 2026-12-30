import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memStore } from "../../testing/store.ts";
import { createPrBatch } from "./engine-pr-batch.ts";

function confWith(prBatch: Record<string, unknown>): string {
	const conf = mkdtempSync(join(tmpdir(), "pr-batch-conf-"));
	writeFileSync(join(conf, "config.json"), JSON.stringify({ schemaVersion: 1, sweep: { prBatch } }), { mode: 0o600 });
	return conf;
}

const emptyPage = {
	data: { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } },
};

describe("createPrBatch timer", () => {
	test("respects intervalMinutes with a fake clock", async () => {
		const conf = confWith({ enabled: true, intervalMinutes: 20, repos: ["acme/app"] });
		let now = 1_000_000;
		let polls = 0;
		const batch = createPrBatch({
			store: memStore(),
			log: () => {},
			outbox: { commit: (fn: () => unknown) => fn() } as never,
			conf,
			now: () => now,
			graphql: async () => {
				polls++;
				return emptyPage;
			},
		});
		await batch.tick();
		expect(polls).toBe(1);
		await batch.tick();
		expect(polls).toBe(1);
		now += 20 * 60_000;
		await batch.tick();
		expect(polls).toBe(2);
	});
	test("disabled or empty repos never poll", async () => {
		let polls = 0;
		const graphql = async () => {
			polls++;
			return emptyPage;
		};
		await createPrBatch({
			store: memStore(),
			log: () => {},
			outbox: { commit: (fn: () => unknown) => fn() } as never,
			conf: confWith({ enabled: false, repos: ["acme/app"] }),
			graphql,
		}).tick();
		await createPrBatch({
			store: memStore(),
			log: () => {},
			outbox: { commit: (fn: () => unknown) => fn() } as never,
			conf: confWith({ enabled: true }),
			graphql,
		}).tick();
		expect(polls).toBe(0);
	});
});
