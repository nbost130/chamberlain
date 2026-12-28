/**
 * The real daemon and the fresh-lane startup guard (#151, fix round 2; src/core/delivery/fresh-start.ts). A daemon asked to start in a mode that does not
 * match what is in flight refuses: exit 6, the reason on stderr and to the operator's alert command, and NOTHING written. A clean start in each mode is
 * unchanged. See crash.test.ts for the overview of these process tests.
 */

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { obsPath } from "./core/obs/db.ts";
import { daemonArgs, registerCrashHooks, rows, TIMEOUT, type World, world } from "./testing/crash-fixtures.ts";

registerCrashHooks();

/** Every table a start could change, as the raw file holds it. */
const disk = (w: World) =>
	JSON.stringify(
		[
			"outbox",
			"held_wakes",
			"wake_command",
			"wake_command_result",
			"wake_command_left",
			"wake_item_claims",
			"state",
			"items",
		].map((t) => rows(w, `SELECT * FROM ${t} ORDER BY 1, 2`)),
	);

const telemetry = (w: World) =>
	[obsPath(w.state), `${obsPath(w.state)}-wal`].map((path) => (existsSync(path) ? readFileSync(path) : undefined));

/** An alert command that records what it is given, so the test can see the operator was told. */
function alerter() {
	const dir = mkdtempSync(`${tmpdir()}/chamberlain-alert-`);
	const log = `${dir}/args.txt`;
	writeFileSync(`${dir}/alert.sh`, `#!/bin/sh\nprintf '%s\\n' "$@" >> ${log}\n`);
	chmodSync(`${dir}/alert.sh`, 0o755);
	return { cmd: `${dir}/alert.sh`, said: () => (existsSync(log) ? readFileSync(log, "utf8") : "") };
}

async function refused(w: World, mode: string) {
	const alert = alerter();
	const p = w.spawn(daemonArgs, undefined, { CHAMBERLAIN_FRESH_CONTEXT: mode, CHAMBERLAIN_ALERT_CMD: alert.cmd });
	const code = await p.exited;
	return { code, err: await new Response(p.stderr).text(), said: alert.said() };
}

describe("the daemon refuses a start whose freshContext does not match what is in flight", () => {
	test(
		"off while a fresh command has no answer: exit 6, the exact commands, the operator told, nothing written",
		async () => {
			const w = await world("Q-fresh-off");
			w.store.wakes.enqueue({ deliveryId: "stuck", message: "text of stuck", queuedAt: 1, kind: "needs_input" });
			w.store.fresh.mint({
				commandId: "stuck#1",
				deliveryId: "stuck",
				seq: 1,
				threadId: "crash-steward-thread",
				gen: 1,
				text: "x",
				newsIds: [],
				createdAt: 1,
			});
			const before = disk(w);
			const obsBefore = telemetry(w);
			const r = await refused(w, "off");
			expect(r.code, r.err).toBe(6);
			expect(r.err).toContain("will not start with freshContext off");
			expect(r.err).toContain("stuck");
			expect(r.err).toContain("fresh-check off");
			expect(r.said).toContain("will not start with freshContext off");
			expect(disk(w)).toBe(before);
			expect(telemetry(w)).toEqual(obsBefore);
		},
		TIMEOUT,
	);

	test(
		"on while a webhook wake is unsettled: exit 6, the exact commands, the operator told, nothing written",
		async () => {
			const w = await world("Q-fresh-on");
			w.store.wakes.enqueue({ deliveryId: "tried", message: "text of tried", queuedAt: 1, kind: "needs_input" });
			w.store.wakes.beginAttempt(w.store.wakes.find("tried")?.id as number, 2);
			const before = disk(w);
			const obsBefore = telemetry(w);
			const r = await refused(w, "every-wake");
			expect(r.code).toBe(6);
			expect(r.err).toContain("will not start with freshContext on");
			expect(r.err).toContain("tried");
			expect(r.err).toContain("fresh-check on");
			expect(r.said).toContain("will not start with freshContext on");
			expect(disk(w)).toBe(before);
			expect(telemetry(w)).toEqual(obsBefore);
		},
		TIMEOUT,
	);
});

describe("a clean start in each mode is unchanged", () => {
	test(
		"on starts, is recorded, and a restart in the same mode is never refused; off starts and records nothing",
		async () => {
			const w = await world("Q-fresh-clean");
			for (const [mode, key] of [
				["every-wake", "on"],
				["every-wake", "on"],
				["off", undefined],
			] as const) {
				const p = w.spawn(daemonArgs, undefined, { CHAMBERLAIN_FRESH_CONTEXT: mode });
				await w.until(`fresh-mode ${key ?? "absent"} for ${mode}`, () => {
					const v = rows(w, "SELECT value FROM state WHERE key = 'fresh-mode'")[0]?.value as string | undefined;
					return key ? v === JSON.stringify(key) : p.exitCode === null && rows(w, "SELECT 1 FROM state").length >= 0;
				});
				await Bun.sleep(key ? 100 : 1500);
				expect(p.exitCode).toBeNull();
				p.kill();
				await p.exited;
			}
			expect(rows(w, "SELECT value FROM state WHERE key = 'fresh-mode'")).toEqual([]);
		},
		TIMEOUT,
	);
});
