import { describe, expect, test } from "bun:test";
import type { GhRead } from "../decide/hold-lookup.ts";
import { readyFindings, readyPrs } from "./ready.ts";

function fakeGh(rows: { n: number; t: string; h: string }[], land: Set<number>): GhRead {
	return async (path) => {
		if (path.includes("/pulls?state=open")) return rows;
		const review = path.match(/\/pulls\/(\d+)\/reviews/);
		if (review) {
			const n = Number(review[1]);
			const head = rows.find((r) => r.n === n)?.h;
			return land.has(n) ? [{ u: "ada", s: "APPROVED", c: head }] : [];
		}
		if (path.includes("/check-runs")) return [];
		if (/\/pulls\/\d+$/.test(path)) return true;
		throw Error(`unexpected ${path}`);
	};
}

describe("readyPrs", () => {
	test("a list longer than an AXI 4000-character body still yields ready PRs", async () => {
		const rows = Array.from({ length: 41 }, (_, i) => ({
			n: i + 1,
			t: `fix: keep the ready check reading a long open-PR list ${i + 1}`.slice(0, 80),
			h: `${i + 1}`.padStart(40, "c"),
		}));
		expect(JSON.stringify(rows).length).toBeGreaterThan(4000);
		const ready = await readyPrs("acme/app", fakeGh(rows, new Set([2, 40])));
		expect(ready.map((p) => p.number)).toEqual([2, 40]);
		expect(readyFindings(ready).map((f) => f.dedupKey)).toEqual([
			`2:${"2".padStart(40, "c")}`,
			`40:${"40".padStart(40, "c")}`,
		]);
	});
	test("an unreadable GitHub reply fails the check", async () => {
		await expect(readyPrs("acme/app", async () => ({ nope: true }))).rejects.toThrow("not a list");
	});
});
