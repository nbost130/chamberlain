/**
 * A proposal whose words and decision are already held, at a scope that does not reach as far as the one picked (#183): the picked scope is
 * filed as a new proposal. It replaces nothing: the narrower rulings stay as they are, before and after the principal confirms it.
 */
import { describe, expect, test } from "bun:test";
import { memStore } from "../../testing/store.ts";
import { addInForce, propose, type RulingOpts, readRulings } from "./rulings.ts";
import { confirmRuling } from "./rulings-change.ts";

const NOW = () => Date.parse("2026-12-01T12:00:00Z");
const said = { words: "Approve", decides: "Lead with a photo" };

function held(opts: RulingOpts = {}) {
	const d = memStore();
	addInForce(d, { ...said, source: "chat", how: "x", opts, by: "owner", quoted: said.words }, NOW);
	return d;
}
const rows = (d: ReturnType<typeof memStore>) => readRulings(d).map((r) => [r.id, r.status, r.scope]);
const again = (d: ReturnType<typeof memStore>, opts?: RulingOpts) =>
	propose(d, { ...said, ...(opts ? { opts } : {}) }, NOW);

describe("a wider scope on wording already held", () => {
	test("is filed as a proposal that changes nothing else, on filing or on the confirm", () => {
		const d = held();
		const r = again(d, { scope: "everywhere" });
		expect(r).toMatchObject({ id: "R2", status: "proposed", scope: "everywhere" });
		expect(r).not.toHaveProperty("alreadyInForce");
		expect(r).not.toHaveProperty("supersedes");
		expect(r.history?.[0]?.what).toBe("proposed by the Steward; a wider scope than R1, which stays as it is");
		expect(rows(d)).toEqual([
			["R1", "in-force", "steward"],
			["R2", "proposed", "everywhere"],
		]);
		confirmRuling(d, "R2", undefined, NOW);
		expect(rows(d)).toEqual([
			["R1", "in-force", "steward"],
			["R2", "in-force", "everywhere"],
		]);
	});

	test("said again, it is that proposal, not another", () => {
		const d = held();
		again(d, { scope: "everywhere" });
		expect(again(d, { scope: "everywhere" })).toMatchObject({ id: "R2", duplicate: true });
		expect(readRulings(d)).toHaveLength(2);
	});

	test("for another repository is its own proposal", () => {
		const d = held({ scope: "repo:acme/site" });
		const r = again(d, { scope: "repo:acme/app" });
		expect(r).toMatchObject({ id: "R2", status: "proposed", scope: "repo:acme/app" });
		expect(r.history?.[0]?.what).toBe("proposed by the Steward");
	});

	test("than a pending proposal is filed beside it: the pending one and what it replaces are left alone", () => {
		const d = memStore();
		addInForce(d, { words: "a", decides: "old", source: "chat", how: "x" }, NOW);
		propose(d, { ...said, opts: { supersedes: ["R1"] } }, NOW);
		const before = JSON.stringify(readRulings(d));
		expect(again(d, { scope: "everywhere" })).not.toHaveProperty("supersedes");
		confirmRuling(d, "R3", undefined, NOW);
		expect(JSON.stringify(readRulings(d).slice(0, 2))).toBe(before);
	});

	test("the same, a narrower or no scope still gives the ruling in force back and writes nothing", () => {
		const d = held({ scope: "everywhere" });
		for (const opts of [undefined, { scope: "steward" }, { scope: "everywhere" }, { scope: "repo:acme/site" }] as const)
			expect(again(d, opts)).toMatchObject({ id: "R1", alreadyInForce: true });
		expect(readRulings(d)).toHaveLength(1);
	});

	test("a repository named in other capitals is the same scope", () => {
		const d = held({ scope: "repo:acme/site" });
		expect(again(d, { scope: "repo:Acme/Site" })).toMatchObject({ id: "R1", alreadyInForce: true });
	});
});

describe("the time bounds of a wider proposal", () => {
	test("are the held ruling's, so widening never makes a temporary ruling permanent", () => {
		const d = held({ expires: "2027-01-01", until: "launch", untilClosed: "acme/site#12" });
		expect(again(d, { scope: "everywhere" })).toMatchObject({
			id: "R2",
			expires: "2027-01-01",
			until: "launch",
			untilClosed: "acme/site#12",
		});
	});

	test("are the save's own when it names one", () => {
		const d = held({ expires: "2027-01-01" });
		expect(again(d, { scope: "everywhere", expires: "2027-06-01" })).toMatchObject({ expires: "2027-06-01" });
	});

	/** Two repositories hold the same wording, each with its own bounds. */
	const two = (first: RulingOpts, second: RulingOpts) => {
		const d = held({ ...first, scope: "repo:acme/site" });
		addInForce(
			d,
			{ ...said, source: "chat", how: "x", opts: { ...second, scope: "repo:acme/app" }, by: "owner", quoted: "ok" },
			NOW,
		);
		return d;
	};

	test("are none when one held in force has none, in either order", () => {
		const bound = { untilClosed: "acme/app#12" };
		for (const d of [two({}, bound), two(bound, {})])
			expect(again(d, { scope: "everywhere" })).not.toHaveProperty("untilClosed");
	});

	test("are never lifted by a pending proposal with none", () => {
		const d = held({ scope: "repo:acme/site", expires: "2027-01-01" });
		propose(d, { ...said, opts: { scope: "repo:acme/app" } }, NOW);
		expect(again(d, { scope: "everywhere" })).toMatchObject({ scope: "everywhere", expires: "2027-01-01" });
	});
});
