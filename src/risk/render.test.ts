/** The risk model's renderings: the view both pages draw, the radar's geometry, the markdown, and the folder's one rule: it stands alone. */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { decl } from "./fixture.ts";
import { RISK_DIMENSIONS, radarGeometry, renderRiskMarkdown, riskView } from "./index.ts";

describe("riskView: what the views draw, with no overall score", () => {
	test("seven axes with their level words, the flag, the chip and the radar; nothing that sums them", () => {
		const v = riskView(decl({ undo: "high" }))!;
		expect(v.axes.map((a) => a.key)).toEqual([...RISK_DIMENSIONS]);
		expect(v.axes.find((a) => a.key === "undo")).toEqual({
			key: "undo",
			label: "Undo",
			level: "high",
			words: "data rewritten, released, or sent outside",
			why: "undo is high for this change",
		});
		expect(Object.keys(v).sort()).toEqual(["axes", "chip", "flagged", "radar"]);
		for (const a of v.axes) expect(Object.keys(a).sort()).toEqual(["key", "label", "level", "why", "words"]);
		expect(riskView(decl())).toEqual({ flagged: false, axes: expect.any(Array), radar: expect.any(Object) });
		expect(riskView(undefined)).toBeUndefined();
		expect(riskView({})).toBeUndefined();
	});
});

describe("radarGeometry: rings, spokes, labels and one dot per dimension, in the order given", () => {
	const g = radarGeometry(riskView(decl({ blast: "high", undo: "medium" }))!.axes);
	test("three rings of seven points, seven spokes with short labels, seven dots", () => {
		expect(g.viewBox).toBe("0 0 280 210");
		expect(g.rings).toHaveLength(3);
		for (const r of g.rings) expect(r.split(" ")).toHaveLength(7);
		expect(g.spokes.map((s) => s.label.text)).toEqual([
			"Blast",
			"Behavior",
			"Undo",
			"Evidence",
			"Sensitivity",
			"Novelty",
			"Deps",
		]);
		expect(g.dots.map((d) => [d.key, d.level])).toEqual(
			RISK_DIMENSIONS.map((d) => [d, decl({ blast: "high", undo: "medium" })[d].level]),
		);
	});
	test("low a third of the way out, medium two thirds, high on the rim; the first spoke straight up", () => {
		const dist = (d: { x: number; y: number }) => Math.round(Math.hypot(d.x - 140, d.y - 105));
		expect(g.dots.map(dist)).toEqual([70, 23, 47, 23, 23, 23, 23]);
		expect(g.dots[0]).toMatchObject({ x: 140, y: 35 });
		expect(g.spokes[0]!.label.anchor).toBe("middle");
		expect(g.shape).toBe(g.dots.map((d) => `${d.x},${d.y}`).join(" "));
	});
});

describe("renderRiskMarkdown: a table a person reads, the flag in words, and the recommendation", () => {
	test("one row per dimension with level, meaning and why; the flag named", () => {
		const md = renderRiskMarkdown(decl({ undo: "high" }), {
			action: "modify",
			why: "no end-to-end run",
			modify: "run it",
		});
		expect(md).toContain("**Flagged.** Risk: Undo");
		expect(md).toContain("| Dimension | Level | Means | Why |");
		expect(md).toContain("| Undo | high | data rewritten, released, or sent outside | undo is high for this change |");
		expect(md.split("\n").filter((l) => /^\| (?!Dimension|---)/.test(l))).toHaveLength(7);
		expect(md).toContain("**Recommendation: Modify.** no end-to-end run");
		expect(md).toContain("Change: run it");
		expect(md).not.toMatch(/score|overall|total/i);
	});
	test("unflagged, with no recommendation", () => {
		const md = renderRiskMarkdown(decl());
		expect(md).toContain("Not flagged.");
		expect(md).not.toContain("Recommendation");
	});
	test("a why cannot break the table or carry markup", () => {
		const d = decl();
		d.blast = { level: "low", why: "a | b <img src=x> c\\" };
		const row = renderRiskMarkdown(d)
			.split("\n")
			.find((l) => l.startsWith("| Blast radius"))!;
		expect(row).toBe("| Blast radius | low | one area | a \\| b &lt;img src=x&gt; c\\\\ |");
	});
});

describe("src/risk/ stands alone", () => {
	const DIR = import.meta.dir;
	const sources = readdirSync(DIR).filter((f) => f.endsWith(".ts"));
	const specifiers = (code: string) =>
		[...code.matchAll(/\b(?:import|export)\b[^"';]*?\bfrom\s*["']([^"']+)["']|\bimport\s*\(?\s*["']([^"']+)["']/g)].map(
			(m) => (m[1] ?? m[2])!,
		);
	test("the scan is not vacuous", () => {
		expect(sources).toContain("model.ts");
		// Built from parts so this file's own text holds no import the scan would read.
		const [im, from] = [["im", "port"].join(""), ["fr", "om"].join("")];
		const sample = `${im} { a } ${from} "../x.ts";\nexport { b } ${from} "./y.ts";\nawait ${im}("z");`;
		expect(specifiers(sample)).toEqual(["../x.ts", "./y.ts", "z"]);
	});
	test("no file here imports anything outside this folder (its tests may use bun:test and node:fs/path)", () => {
		const bad = sources.flatMap((f) =>
			specifiers(readFileSync(join(DIR, f), "utf8"))
				.filter((s) => {
					if (s.startsWith(".")) return normalize(join(DIR, s)).replace(/\/[^/]+$/, "") !== DIR;
					return !(f.endsWith(".test.ts") && ["bun:test", "node:fs", "node:path"].includes(s));
				})
				.map((s) => `${f} imports ${s}`),
		);
		expect(bad).toEqual([]);
	});
});
