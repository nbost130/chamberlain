import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
	OPEN_LOOPS_CAP,
	openLoopsPath,
	parseFreshPolicy,
	recentConversationPath,
} from "./fresh-context.ts";

const dirs: string[] = [];
afterEach(() => {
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

describe("the two files and the pointer", () => {
	test("the pointer names both files, in the state directory, and says to read them first", () => {
		const p = freshPointer("/state");
		expect(p).toContain(openLoopsPath("/state"));
		expect(p).toContain(recentConversationPath("/state"));
		expect(openLoopsPath("/state")).toBe("/state/steward-open-loops.md");
		expect(recentConversationPath("/state")).toBe("/state/steward-recent-conversation.md");
		expect(p).toContain("FIRST");
		expect(p).toContain("about 20 lines");
	});
	test("both blocks name what only the conversation held: fix-round counts, rollup membership, promised follow-ups, holds", () => {
		for (const text of [freshPointer("/state"), continuityNote("/state", ["x"])])
			for (const word of ["fix-round count", "next rollup", "follow-up", "holds with their owners"])
				expect(text).toContain(word);
	});
	test("ensureFreshFiles creates what is missing at mode 0600 and never touches a file that exists", () => {
		const d = mkdtempSync(`${tmpdir()}/chamberlain-fresh-`);
		dirs.push(d);
		writeFileSync(openLoopsPath(d), "- keep me\n");
		expect(ensureFreshFiles(d)).toEqual(["steward-recent-conversation.md"]);
		expect(readFileSync(openLoopsPath(d), "utf8")).toBe("- keep me\n");
		expect(statSync(recentConversationPath(d)).mode & 0o777).toBe(0o600);
		expect(ensureFreshFiles(d)).toEqual([]);
	});

	test("continuity: missing and starter files are not ready; written, small, clean files are", () => {
		const d = mkdtempSync(`${tmpdir()}/chamberlain-fresh-`);
		dirs.push(d);
		expect(continuityProblems(d)).toHaveLength(2);
		ensureFreshFiles(d);
		expect(continuityProblems(d).every((p) => p.endsWith("not written yet"))).toBe(true);
		writeFileSync(openLoopsPath(d), "- PR #152 review (Steward)\n");
		writeFileSync(recentConversationPath(d), "Operator: hold. Steward: held.\n");
		expect(continuityProblems(d)).toEqual([]);
	});
	test("continuity: over a cap, or holding a credential shape of any kind the scrubber knows, is a problem that names the file and never the text", () => {
		const d = mkdtempSync(`${tmpdir()}/chamberlain-fresh-`);
		dirs.push(d);
		writeFileSync(recentConversationPath(d), "fine\n");
		for (const text of [
			"x".repeat(OPEN_LOOPS_CAP + 1),
			`token ghp_${"a1b2c3d4e5".repeat(4)}`,
			"Authorization: Bearer abcdefghijklmnop",
			`key sk-${"Z9y8x7w6".repeat(3)}`,
			`-----BEGIN ${"OPENSSH"} PRIVATE KEY-----`,
			`slack xox${"b"}-${"1234567890"}-${"abcdefghij"}`,
			`aws AK${"IA"}${"ABCDEFGHIJKLMNOP"}`,
		]) {
			writeFileSync(openLoopsPath(d), text);
			const problems = continuityProblems(d);
			expect(problems).toHaveLength(1);
			expect(problems[0]).toMatch(/^steward-open-loops\.md: (over its|holds credential)/);
			expect(problems[0]).not.toContain("ghp_");
		}
	});

	test("continuity: an empty or whitespace-only file is not ready", () => {
		const d = mkdtempSync(`${tmpdir()}/chamberlain-fresh-`);
		dirs.push(d);
		for (const text of ["", "   \n\t\n"]) {
			writeFileSync(openLoopsPath(d), text);
			writeFileSync(recentConversationPath(d), "Operator: hold. Steward: held.\n");
			expect(continuityProblems(d)).toEqual(["steward-open-loops.md: empty"]);
			writeFileSync(openLoopsPath(d), "- a real loop\n");
			writeFileSync(recentConversationPath(d), text);
			expect(continuityProblems(d)).toEqual(["steward-recent-conversation.md: empty"]);
		}
	});
	test("continuity: a URL with credentials in its userinfo is credential-shaped; an ordinary link is not", () => {
		const d = mkdtempSync(`${tmpdir()}/chamberlain-fresh-`);
		dirs.push(d);
		writeFileSync(recentConversationPath(d), "fine\n");
		const longScheme = `${"abcdefghijklmnopqrstuvwx"}://${"user"}:${"pa55word"}@example.com/x`;
		const userinfo = [
			longScheme,
			`https://${"user"}:${"pa55word"}@example.com/repo`,
			`ssh://${"tok3n"}@example.com`,
			`postgres://${"app"}:${"hunter2"}@db:5432/x`,
		];
		for (const url of userinfo) {
			writeFileSync(openLoopsPath(d), `- see ${url} for the repo\n`);
			expect(continuityProblems(d)).toEqual(["steward-open-loops.md: holds credential-shaped text"]);
		}
		writeFileSync(
			openLoopsPath(d),
			"- review https://github.com/nbost130/chamberlain/pull/152 and mail me@example.com\n",
		);
		expect(continuityProblems(d)).toEqual([]);
	});
});
