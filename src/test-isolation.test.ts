/**
 * The promises of the test preload (src/test-setup.ts) about the environment, checked in a child process that loads the preload the way
 * `bun test` does and prints what its environment holds.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dir, "..");

/** Runs one tiny test file under the repository's own `bun test` (so bunfig.toml loads the preload) and returns what its environment held. */
function envSeenByTests(extra: Record<string, string>): Record<string, string | null> {
	const dir = mkdtempSync(join(tmpdir(), "isolation-probe-"));
	try {
		const out = join(dir, "seen.json");
		const file = join(dir, "probe.test.ts");
		writeFileSync(
			file,
			`import { test } from "bun:test";\nimport { writeFileSync } from "node:fs";\ntest("probe", () => writeFileSync(${JSON.stringify(out)}, JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(extra))}.map((k) => [k, process.env[k] ?? null])))));\n`,
		);
		const r = Bun.spawnSync({
			cmd: [process.execPath, "test", file],
			cwd: repo,
			env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...extra },
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(r.exitCode, r.stderr.toString()).toBe(0);
		return JSON.parse(readFileSync(out, "utf8"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("the live T3 contract switches reach the tests, so the opt-in contract test can be switched on (#161)", () => {
	const wanted = {
		CHAMBERLAIN_T3_CONTRACT: "1",
		CHAMBERLAIN_T3_CONTRACT_ORIGIN: "http://127.0.0.1:3773",
		CHAMBERLAIN_T3_CONTRACT_TOKEN_FILE: "/some/where/token",
		CHAMBERLAIN_T3_CONTRACT_THREAD: "t-1",
		CHAMBERLAIN_T3_CONTRACT_THREAD2: "t-2",
	};
	expect(envSeenByTests(wanted)).toEqual(wanted);
});

test("every other CHAMBERLAIN_*, ALERT_DESK_*, DESK_* and GIT_* variable is still dropped, and a lookalike name is not kept", () => {
	const seen = envSeenByTests({
		CHAMBERLAIN_T3_CONTRACTS: "x",
		CHAMBERLAIN_T3_TOKEN: "x",
		CHAMBERLAIN_STEWARD_THREAD: "x",
		ALERT_DESK_THREAD: "x",
		DESK_THREAD: "x",
		GIT_DIR: "x",
	});
	expect(Object.values(seen).every((v) => v === null)).toBe(true);
});
