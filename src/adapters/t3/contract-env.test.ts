import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertScratchThreads, readTokenFile } from "./contract-env.ts";
import type { fetchShellSnapshot } from "./rpc.ts";

const shell =
	(threads: { id: string; title?: string }[]): typeof fetchShellSnapshot =>
	async () => ({ threads });

describe("the scratch-thread guard of the live contract tests (#161)", () => {
	const scratch = shell([
		{ id: "a", title: "chamberlain-contract-Throwaway-A" },
		{ id: "b", title: "contract throwaway b" },
		{ id: "work", title: "Steward" },
	]);
	afterEach(() => {
		delete process.env.CHAMBERLAIN_STEWARD_THREAD;
	});

	test("two scratch threads, found by title in any case, are allowed", async () => {
		await expect(assertScratchThreads("http://x", "t", ["a", "b"], scratch)).resolves.toBeUndefined();
	});
	test("a thread whose title does not say it is scratch is refused, even beside a scratch one", async () => {
		await expect(assertScratchThreads("http://x", "t", ["a", "work"], scratch)).rejects.toThrow("not a scratch thread");
	});
	test("a thread the server does not have is refused", async () => {
		await expect(assertScratchThreads("http://x", "t", ["nope"], scratch)).rejects.toThrow("is not on");
	});
	test("no target, and one thread named twice, are refused", async () => {
		await expect(assertScratchThreads("http://x", "t", ["", ""], scratch)).rejects.toThrow("no scratch thread");
		await expect(assertScratchThreads("http://x", "t", ["a", "a"], scratch)).rejects.toThrow("different threads");
	});
	test("the Steward's thread is refused before the server is asked, whatever its title", async () => {
		process.env.CHAMBERLAIN_STEWARD_THREAD = "a";
		let asked = false;
		const spy: typeof fetchShellSnapshot = async (...args) => {
			asked = true;
			return scratch(...args);
		};
		await expect(assertScratchThreads("http://x", "t", ["a"], spy)).rejects.toThrow("Steward");
		expect(asked).toBe(false);
	});
});

describe("the token file of the live contract tests", () => {
	const dir = mkdtempSync(join(tmpdir(), "contract-env-"));
	afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 0 }));
	test("a private file is read and trimmed; any other mode is refused without reading it", () => {
		const f = join(dir, "t");
		writeFileSync(f, "secret-value\n", { mode: 0o600 });
		chmodSync(f, 0o600);
		expect(readTokenFile(f)).toBe("secret-value");
		chmodSync(f, 0o644);
		expect(() => readTokenFile(f)).toThrow("not a private file");
		chmodSync(f, 0o660);
		expect(() => readTokenFile(f)).toThrow("not a private file");
	});
	test("no path is no token", () => expect(readTokenFile("")).toBe(""));
});
