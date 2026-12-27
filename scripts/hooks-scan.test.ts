import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configScan, secretScan } from "./hooks.ts";

const dir = mkdtempSync(join(tmpdir(), "hooks-scan-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A stand-in gitleaks that records its arguments and exits with `code`, alone on its own PATH. */
function fakeGitleaks(code: number): { PATH: string } {
	const bin = mkdtempSync(join(dir, "bin-"));
	const file = join(bin, "gitleaks");
	writeFileSync(file, `#!/bin/sh\necho "$@" > "${join(bin, "args")}"\nexit ${code}\n`);
	chmodSync(file, 0o755);
	return { PATH: bin };
}

describe("secretScan", () => {
	test("scans the staged changes, redacted, and passes a clean result", async () => {
		const env = fakeGitleaks(0);
		expect(await secretScan(dir, env)).toBe(0);
		expect(readFileSync(join(env.PATH, "args"), "utf8").trim()).toBe("git --staged --redact --no-banner .");
	});
	test("fails the commit on a finding", async () => {
		expect(await secretScan(dir, fakeGitleaks(1))).toBe(1);
	});
	test("passes when gitleaks is not installed", async () => {
		expect(await secretScan(dir, { PATH: mkdtempSync(join(dir, "empty-")) })).toBe(0);
	});
});

describe("configScan", () => {
	test("never stops a commit, even when plumbline cannot run", async () => {
		expect(await configScan(mkdtempSync(join(dir, "bare-")), { PATH: "" })).toBe(0);
	});
});
