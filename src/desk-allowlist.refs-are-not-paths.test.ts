/** desk-allowlist, continued: a ref or repo is never a filesystem path, and a prototype key is never a command. */

import { describe, expect, test } from "bun:test";
import { parseShapes } from "./core/desk-shapes.ts";
import { checkCommand } from "./desk-allowlist.ts";
import { allowed, refused } from "./testing/desk-allowlist-fixtures.ts";

describe("a git ref cannot be a path outside the checkout (git would read it as --no-index)", () => {
	test.each([
		"git diff /dev/null /etc/hostname",
		"git diff --no-color /dev/null /etc/hostname",
		"git diff /dev/null",
		"git diff ../../../../etc/hostname",
		"git diff ./x",
		"git diff .env",
		"git diff a/../../x",
		"git diff main x/..",
		"git log /etc/hostname",
		"gh run list --repo ../etc",
		"gh run list --repo ./x",
	])("%s is refused", (cmd) => {
		refused(cmd);
	});
	test.each([
		"git diff main",
		"git diff origin/main",
		"git diff 'HEAD~2'",
		"git diff v1.2.3",
		"git diff a1b2c3d",
		"git diff main..feature",
		"git diff main...feature",
		"git diff feature/x.y",
		"git diff 'HEAD@{1}'",
		"gh run list --repo example-org/.github",
	])("%s is still allowed", (cmd) => allowed(cmd));
	test("an operator's shape that uses the ref kind gets the same rule", () => {
		const shapes = parseShapes({ mytool: { positional: "ref", max: 2 } });
		expect(checkCommand("mytool main origin/main", { morning: [], shapes })).toEqual({ ok: true });
		for (const c of ["mytool /etc/hostname", "mytool ../x", "mytool .hidden", "mytool a/../../x"])
			expect(checkCommand(c, { morning: [], shapes }).ok).toBe(false);
	});
});

describe("a prototype key is not a command on the allowlist", () => {
	test.each(["constructor", "toString", "valueOf", "__proto__", "hasOwnProperty"])("%s is refused", (name) => {
		expect(refused(name)).toContain("is not on the allowlist");
	});
});
