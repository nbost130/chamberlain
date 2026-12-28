import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryCapability } from "../../testing/capability.ts";
import { createApp } from "../../web/app.ts";
import { openStore } from "../store/sqlite-store.ts";
import { TOKEN_HEADER } from "./capability.ts";
import {
	ackReported,
	checkReported,
	listReported,
	loadReportedPolicies,
	recordReported,
	resolveReportedPolicy,
} from "./reported.ts";
import { runReported } from "./reported-cli.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe("reported ledger", () => {
	test("two-phase check is read-only; escalating default fires at t0, +24h, +72h, +168h (max 4)", () => {
		const store = openStore(":memory:");
		const t0 = Date.UTC(2026, 11, 1, 8, 0, 0);
		const cand = [{ key: "check:example-repo:sentry", sig: "sig-v1", summary: "5xx spike" }];

		// Read-only check leaves DB untouched
		const pre = checkReported(store, { source: "example-repo-health", candidates: cand, now: t0 });
		expect(pre.report).toHaveLength(1);
		expect(pre.report[0]?.reason).toBe("new");
		expect(listReported(store)).toHaveLength(0);

		// Commit #1 at t0
		const r1 = recordReported(store, { source: "example-repo-health", candidates: cand, now: t0 });
		expect(r1.report).toHaveLength(1);
		expect(r1.report[0]?.notificationCount).toBe(1);

		// +12h unchanged: suppressed
		const c12 = checkReported(store, { source: "example-repo-health", candidates: cand, now: t0 + 12 * HOUR });
		expect(c12.suppress).toHaveLength(1);
		expect(c12.suppress[0]?.reason).toBe("suppressed");

		// +24h unchanged: escalating repeat #2
		const r2 = recordReported(store, { source: "example-repo-health", candidates: cand, now: t0 + DAY });
		expect(r2.report).toHaveLength(1);
		expect(r2.report[0]?.reason).toBe("repeat-due");
		expect(r2.report[0]?.notificationCount).toBe(2);

		// +24h + 48h (<72h): suppressed
		expect(
			checkReported(store, { source: "example-repo-health", candidates: cand, now: t0 + DAY + 48 * HOUR }).suppress,
		).toHaveLength(1);

		// +24h + 72h: repeat #3
		const r3 = recordReported(store, { source: "example-repo-health", candidates: cand, now: t0 + 4 * DAY });
		expect(r3.report).toHaveLength(1);
		expect(r3.report[0]?.notificationCount).toBe(3);

		// +4d + 7d: repeat #4 (max)
		const r4 = recordReported(store, { source: "example-repo-health", candidates: cand, now: t0 + 11 * DAY });
		expect(r4.report).toHaveLength(1);
		expect(r4.report[0]?.notificationCount).toBe(4);

		// +30d still unchanged: cap reached, stays suppressed
		const cCap = checkReported(store, { source: "example-repo-health", candidates: cand, now: t0 + 30 * DAY });
		expect(cCap.suppress).toHaveLength(1);
		expect(cCap.report).toHaveLength(0);
	});

	test("material signature change re-arms immediately (including on-change-only and acknowledged items)", () => {
		const store = openStore(":memory:");
		const t0 = Date.UTC(2026, 11, 1, 8, 0, 0);

		const r1 = recordReported(store, {
			source: "tooling-scan",
			candidates: [{ key: "pkg:bun", sig: "1.3.0->1.4.0", summary: "bun 1.4.0 available" }],
			policy: { onChangeOnly: true },
			now: t0,
		});
		expect(r1.report).toHaveLength(1);

		// Unchanged stays silent forever under on-change-only
		const quiet = checkReported(store, {
			source: "tooling-scan",
			candidates: [{ key: "pkg:bun", sig: "1.3.0->1.4.0" }],
			policy: { onChangeOnly: true },
			now: t0 + 14 * DAY,
		});
		expect(quiet.suppress).toHaveLength(1);

		// Acknowledged item stays silent while unchanged
		ackReported(store, { source: "tooling-scan", key: "pkg:bun", note: "waiting", now: t0 + HOUR });
		const ackQuiet = checkReported(store, {
			source: "tooling-scan",
			candidates: [{ key: "pkg:bun", sig: "1.3.0->1.4.0" }],
			policy: { onChangeOnly: true },
			now: t0 + 2 * HOUR,
		});
		expect(ackQuiet.suppress[0]?.reason).toBe("acknowledged");

		// New version arrives -> contentSig changes -> re-arms immediately
		const changed = recordReported(store, {
			source: "tooling-scan",
			candidates: [{ key: "pkg:bun", sig: "1.3.0->1.5.0", summary: "bun 1.5.0 available" }],
			policy: { onChangeOnly: true },
			now: t0 + 3 * HOUR,
		});
		expect(changed.report).toHaveLength(1);
		expect(changed.report[0]?.reason).toBe("sig-changed");
	});

	test("shadow mode counters and signatures stay completely isolated from live mode", () => {
		const store = openStore(":memory:");
		const t0 = Date.UTC(2026, 11, 1, 8, 0, 0);
		const cand = [{ key: "gh:org/repo#1", sig: "comment-100" }];

		const s1 = recordReported(store, { source: "github-waiting", candidates: cand, mode: "shadow", now: t0 });
		expect(s1.report).toHaveLength(1);
		expect(s1.report[0]?.notify).toBe(false);
		expect(s1.report[0]?.wouldNotify).toBe(true);

		// Second shadow tick unchanged -> suppressed in shadow
		const s2 = checkReported(store, { source: "github-waiting", candidates: cand, mode: "shadow", now: t0 + HOUR });
		expect(s2.suppress).toHaveLength(1);

		// Switching live reports for the first time cleanly
		const live = recordReported(store, {
			source: "github-waiting",
			candidates: cand,
			mode: "live",
			now: t0 + 2 * HOUR,
		});
		expect(live.report).toHaveLength(1);
		expect(live.report[0]?.notify).toBe(true);
		expect(live.report[0]?.reason).toBe("new");
	});

	test("resolveAbsent resolves cleared items so a recurrence triggers fresh", () => {
		const store = openStore(":memory:");
		const t0 = Date.UTC(2026, 11, 1, 8, 0, 0);

		recordReported(store, {
			source: "fleet-tidy",
			candidates: [{ key: "host:relay-host:disk", sig: "90pct" }],
			resolveAbsent: true,
			now: t0,
		});
		const cleared = recordReported(store, {
			source: "fleet-tidy",
			candidates: [],
			resolveAbsent: true,
			now: t0 + HOUR,
		});
		expect(cleared.resolvedAbsent).toEqual(["host:relay-host:disk"]);

		const recurred = checkReported(store, {
			source: "fleet-tidy",
			candidates: [{ key: "host:relay-host:disk", sig: "90pct" }],
			now: t0 + 2 * HOUR,
		});
		expect(recurred.report).toHaveLength(1);
		expect(recurred.report[0]?.reopened).toBe(true);
	});

	test("configurable policies load from reported-policies.json and CLI flags", () => {
		const dir = mkdtempSync(join(tmpdir(), "chamberlain-rep-cfg-"));
		try {
			writeFileSync(
				join(dir, "reported-policies.json"),
				JSON.stringify({
					default: { intervals: ["12h", "48h"], maxNotifications: 3 },
					sources: { "tooling-scan": { onChangeOnly: true } },
				}),
			);
			const file = loadReportedPolicies(dir);
			const pDef = resolveReportedPolicy("report:other", {}, file);
			expect(pDef.repeat.intervalsMs).toEqual([12 * HOUR, 48 * HOUR]);
			expect(pDef.repeat.maxNotifications).toBe(3);

			const pTool = resolveReportedPolicy("report:tooling-scan", {}, file);
			expect(pTool.name).toBe("on-change");
			expect(pTool.repeat.maxNotifications).toBe(1);
			expect(pTool.rearmOnChange).toBe(true);

			// CLI round-trip
			const store = openStore(":memory:");
			const c1 = runReported(
				store,
				["record", "--source", "tooling-scan", "--key", "pkg:ripgrep", "--sig", "14->15", "--json"],
				{ confDir: dir },
			);
			expect(c1.exit).toBe(0);
			const c2 = runReported(
				store,
				["check", "--source", "tooling-scan", "--key", "pkg:ripgrep", "--sig", "14->15", "--json"],
				{ confDir: dir },
			);
			expect(c2.exit).toBe(0);
			expect(JSON.parse(c2.out as string).suppress).toHaveLength(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("HTTP /api/reported/* requires full key authority and blocks view key", async () => {
		const store = openStore(":memory:");
		const fullTok = "full-secret-token-1234567890-abcdef12";
		const viewTok = "view-secret-token-1234567890-abcdef12";
		const { capability } = memoryCapability(fullTok, { now: Date.now() }, viewTok);
		const app = createApp({
			store,
			state: tmpdir(),
			hosts: ["127.0.0.1"],
			capability,
			log: () => {},
		});

		const viewGet = await app.fetch(
			new Request("http://127.0.0.1/api/reported", {
				headers: { Host: "127.0.0.1", Origin: "http://127.0.0.1", [TOKEN_HEADER]: viewTok },
			}),
		);
		expect(viewGet.status).toBe(403);

		const fullRecord = await app.fetch(
			new Request("http://127.0.0.1/api/reported/record", {
				method: "POST",
				headers: {
					Host: "127.0.0.1",
					Origin: "http://127.0.0.1",
					"Content-Type": "application/json",
					"x-decision-queue": "1",
					[TOKEN_HEADER]: fullTok,
				},
				body: JSON.stringify({
					source: "vigil-digest",
					mode: "shadow",
					candidates: [{ key: "story:disk-warn", sig: "abc123", summary: "Disk warning" }],
				}),
			}),
		);
		expect(fullRecord.status).toBe(200);
		const recBody = (await fullRecord.json()) as { recorded: number; report: unknown[] };
		expect(recBody.recorded).toBe(1);
		expect(recBody.report).toHaveLength(1);

		const fullList = await app.fetch(
			new Request("http://127.0.0.1/api/reported?source=vigil-digest", {
				headers: { Host: "127.0.0.1", Origin: "http://127.0.0.1", [TOKEN_HEADER]: fullTok },
			}),
		);
		expect(fullList.status).toBe(200);
		const listBody = (await fullList.json()) as { items: Array<{ key: string }> };
		expect(listBody.items.map((i) => i.key)).toEqual(["story:disk-warn"]);
	});
});
