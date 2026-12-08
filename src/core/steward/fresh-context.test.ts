import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { memStore } from "../../testing/store.ts";
import { REPO, setCompiled } from "../config/config.ts";
import { recordLoopsCutover } from "../ops/loops.ts";
import {
	continuityNote,
	continuityProblems,
	DEFAULT_FRESH_POLICY,
	DEFAULT_FRESH_TOKENS,
	ensureFreshFiles,
	FRESH_POLICIES,
	type FreshConfig,
	freshDecision,
	freshPointer,
	loopsCommand,
	openLoopsPath,
	parseFreshPolicy,
	recentConversationPath,
} from "./fresh-context.ts";

const dirs: string[] = [];
afterEach(() => {
	setCompiled();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const cfg = (policy: FreshConfig["policy"]): FreshConfig => ({
	policy,
	thresholdTokens: DEFAULT_FRESH_TOKENS,
	state: "/s",
});

describe("the policy setting", () => {
	test("defaults to off, with a 120k threshold", () => {
		expect(DEFAULT_FRESH_POLICY).toBe("off");
		expect(DEFAULT_FRESH_TOKENS).toBe(120_000);
		expect(parseFreshPolicy(undefined)).toEqual({ policy: "off" });
		expect(parseFreshPolicy("  ")).toEqual({ policy: "off" });
	});
	test("takes exactly the three names, case-insensitively", () => {
		for (const p of FRESH_POLICIES) expect(parseFreshPolicy(p).policy).toBe(p);
		expect(parseFreshPolicy("OFF").policy).toBe("off");
	});
	test("a value that is none of them is the default, and is reported", () => {
		expect(parseFreshPolicy("always")).toEqual({ policy: "off", unknown: "always" });
	});
});

describe("the decision", () => {
	test("every-wake is fresh whatever the size, even unread", () => {
		expect(freshDecision(cfg("every-wake"), undefined).fresh).toBe(true);
		expect(freshDecision(cfg("every-wake"), 5).fresh).toBe(true);
	});
	test("off is never fresh", () => {
		expect(freshDecision(cfg("off"), 10_000_000).fresh).toBe(false);
	});
	test("threshold: the line itself is fresh, one under is not, unread is not", () => {
		expect(freshDecision(cfg("threshold"), 119_999).fresh).toBe(false);
		expect(freshDecision(cfg("threshold"), 120_000).fresh).toBe(true);
		expect(freshDecision(cfg("threshold"), undefined).fresh).toBe(false);
	});
});

describe("live loops pointer and recent-conversation file", () => {
	test("loopsCommand binds CHAMBERLAIN_STATE and resolves via selfCommand in both source and compiled builds", () => {
		expect(loopsCommand("/state")).toBe(`CHAMBERLAIN_STATE=/state bun ${REPO}/src/core/ops/loops-cli.ts`);
		setCompiled(true);
		expect(loopsCommand("/state")).toBe("CHAMBERLAIN_STATE=/state chamberlain loops");
		expect(loopsCommand("/dir with space/s")).toBe("CHAMBERLAIN_STATE='/dir with space/s' chamberlain loops");
	});

	test("the pointer names the live DB command and recent-conversation file, and says to read both first", () => {
		const p = freshPointer("/state");
		expect(p).toContain(`${loopsCommand("/state")} list`);
		expect(p).toContain(recentConversationPath("/state"));
		expect(openLoopsPath("/state")).toBe("/state/steward-open-loops.md");
		expect(recentConversationPath("/state")).toBe("/state/steward-recent-conversation.md");
		expect(p).toContain("FIRST");
		expect(p).toContain("about 20 lines");
	});

	test("both blocks name what only the conversation holds: fix-round counts, rollup membership, promised follow-ups, and ask + afk hold", () => {
		for (const text of [
			freshPointer("/state"),
			continuityNote("/state", ["open loops: database cutover not recorded yet"]),
		])
			for (const word of ["fix-round count", "next rollup", "follow-up", "`ask` + `afk hold`"])
				expect(text).toContain(word);
	});

	test("continuityNote reports cutover as operator-approved and omits legacy migration when only recent-conversation has a problem", () => {
		const cutoverOnly = continuityNote("/state", ["open loops: legacy steward-open-loops.md has not been cut over"]);
		expect(cutoverOnly).toContain("do not run `cutover` without the operator's approval");
		expect(cutoverOnly).toContain("cutover --empty");
		expect(cutoverOnly).not.toContain("Write the operator's last few messages");

		const recentOnly = continuityNote("/state", ["steward-recent-conversation.md: over its 4096 byte cap"]);
		expect(recentOnly).toContain("steward-recent-conversation.md");
		expect(recentOnly).not.toContain("steward-open-loops.md");
		expect(recentOnly).not.toContain("cutover");
	});

	test("ensureFreshFiles creates only steward-recent-conversation.md at mode 0600 and never touches legacy steward-open-loops.md", () => {
		const d = mkdtempSync(`${tmpdir()}/chamberlain-fresh-`);
		dirs.push(d);
		writeFileSync(openLoopsPath(d), "- keep me\n");
		expect(ensureFreshFiles(d)).toEqual(["steward-recent-conversation.md"]);
		expect(readFileSync(openLoopsPath(d), "utf8")).toBe("- keep me\n");
		expect(statSync(recentConversationPath(d)).mode & 0o777).toBe(0o600);
		expect(ensureFreshFiles(d)).toEqual([]);

		const d2 = mkdtempSync(`${tmpdir()}/chamberlain-fresh-`);
		dirs.push(d2);
		expect(ensureFreshFiles(d2)).toEqual(["steward-recent-conversation.md"]);
		expect(existsSync(openLoopsPath(d2))).toBe(false);
	});

	test("continuity: blocks until cutover is recorded and recent-conversation is written; legacy file stays intact as rollback copy", () => {
		const d = mkdtempSync(`${tmpdir()}/chamberlain-fresh-`);
		dirs.push(d);
		const store = memStore();
		expect(continuityProblems(d, store)).toHaveLength(2);
		ensureFreshFiles(d);
		expect(continuityProblems(d, store)).toEqual([
			expect.stringContaining("database cutover not recorded yet"),
			"steward-recent-conversation.md: not written yet",
		]);
		writeFileSync(openLoopsPath(d), "- PR #152 review (Steward)\n");
		writeFileSync(recentConversationPath(d), "Operator: hold. Steward: held.\n");
		expect(continuityProblems(d, store)).toEqual([expect.stringContaining("legacy steward-open-loops.md")]);

		recordLoopsCutover(store);
		expect(continuityProblems(d, store)).toEqual([]);
		expect(readFileSync(openLoopsPath(d), "utf8")).toBe("- PR #152 review (Steward)\n");
	});

	test("continuity: oversized or credential-bearing recent-conversation file is blocked without leaking content", () => {
		const d = mkdtempSync(`${tmpdir()}/chamberlain-fresh-`);
		dirs.push(d);
		const store = memStore();
		recordLoopsCutover(store);
		for (const text of [
			"x".repeat(4 * 1024 + 1),
			`token ghp_${"a1b2c3d4e5".repeat(4)}`,
			"Authorization: Bearer abcdefghijklmnop",
			`key sk-${"Z9y8x7w6".repeat(3)}`,
			`-----BEGIN ${"OPENSSH"} PRIVATE KEY-----`,
			`slack xox${"b"}-${"1234567890"}-${"abcdefghij"}`,
			`aws AK${"IA"}${"ABCDEFGHIJKLMNOP"}`,
			"page key AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE",
		]) {
			writeFileSync(recentConversationPath(d), text);
			const problems = continuityProblems(d, store);
			expect(problems).toHaveLength(1);
			expect(problems[0]).toMatch(/^steward-recent-conversation\.md: (over its|holds credential)/);
			expect(problems[0]).not.toContain("ghp_");
		}
	});

	test("continuity: empty recent-conversation or URL with userinfo credentials is blocked; ordinary URLs pass", () => {
		const d = mkdtempSync(`${tmpdir()}/chamberlain-fresh-`);
		dirs.push(d);
		const store = memStore();
		recordLoopsCutover(store);
		for (const text of ["", "   \n\t\n"]) {
			writeFileSync(recentConversationPath(d), text);
			expect(continuityProblems(d, store)).toEqual(["steward-recent-conversation.md: empty"]);
		}
		for (const url of [
			`https://${"user"}:${"pa55word"}@example.com/repo`,
			`ssh://${"tok3n"}@example.com`,
			`postgres://${"app"}:${"hunter2"}@db:5432/x`,
		]) {
			writeFileSync(recentConversationPath(d), `see ${url}\n`);
			expect(continuityProblems(d, store)).toEqual(["steward-recent-conversation.md: holds credential-shaped text"]);
		}
		writeFileSync(
			recentConversationPath(d),
			"Operator reviewed https://github.com/nbost130/chamberlain/pull/152 and mailed me@example.com\n",
		);
		expect(continuityProblems(d, store)).toEqual([]);
	});
});
