/** The registry's parts for the entry points: what each command does on a server whose adapter has no such part. */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { threadModelsFor } from "../models-readiness.ts";
import { adapterCommand, adapterNameFor, findEntry, receiptWorker } from "./index.ts";

const conf = (servers: object[]) => {
	const dir = mkdtempSync(`${tmpdir()}/chamberlain-tools-`);
	writeFileSync(`${dir}/config.json`, JSON.stringify({ schemaVersion: 1, servers }), { mode: 0o600 });
	return dir;
};
const other = { name: "main", adapter: "other" };

describe("adapter commands and entry parts", () => {
	const spies: { mockRestore(): void }[] = [];
	afterEach(() => {
		for (const s of spies.splice(0)) s.mockRestore();
	});

	test("a T3 command on a config with no T3 server says which server it needs, and exits 1", async () => {
		const err = spyOn(console, "error").mockImplementation(() => {});
		spies.push(err);
		const tool = await adapterCommand("peek", conf([other]));
		expect(await tool.main([])).toBe(1);
		expect(err.mock.calls).toEqual([["chamberlain peek: needs a t3 server, and config.json lists none"]]);
	});
	test("with a T3 server, or a config that cannot be read, the command itself is loaded", async () => {
		const t3 = { name: "main", adapter: "t3", origin: "http://127.0.0.1:1", tokenFile: "read-token" };
		const real = await import("./t3/peek.ts");
		expect((await adapterCommand("peek", conf([t3, other]))).main).toBe(real.main);
		const broken = mkdtempSync(`${tmpdir()}/chamberlain-tools-`);
		writeFileSync(`${broken}/config.json`, "{", { mode: 0o600 });
		expect((await adapterCommand("peek", broken)).main).toBe(real.main);
	});
	test("a command no adapter has is an error", async () => {
		await expect(adapterCommand("nope", conf([other]))).rejects.toThrow('no adapter has a command "nope"');
	});
	test("a server is looked up by name, with no name the home server; an unreadable config counts as t3", () => {
		const c = conf([{ name: "away", adapter: "t3", environmentId: "e" }, other]);
		expect(adapterNameFor(c)).toBe("other");
		expect(adapterNameFor(c, "away")).toBe("t3");
		expect(adapterNameFor(c, "gone")).toBeUndefined();
		expect(adapterNameFor(conf([]))).toBe("t3");
	});
	test("an unknown server is reported as unlisted, not as the home server's adapter", () => {
		const c = conf([other]);
		expect(threadModelsFor(c, "gone")).toEqual({ missing: 'config.json lists no server "gone"', reason: "config" });
		expect(threadModelsFor(c, "main")).toEqual({
			missing: 'server "main" uses the other adapter, which has no thread models',
			reason: "unsupported",
		});
	});
	test("the receipt worker is found by its argument alone", () => {
		expect(receiptWorker("--receipt-worker")).toBe(findEntry("t3")?.receipts);
		expect(receiptWorker(undefined)).toBeUndefined();
		expect(receiptWorker("--other")).toBeUndefined();
		expect(findEntry("constructor")).toBeUndefined();
	});
});
