/**
 * A proposal whose words and decision are already held, at a scope that does not reach as far as the one picked (#183): the picked scope is
 * filed as a new proposal against the held ruling. Nothing in force changes until the principal confirms it, and then it replaces the narrower.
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
	test("is filed as a proposal that replaces the held ruling only when confirmed", () => {
		const d = held();
		const r = again(d, { scope: "everywhere" });
		expect(r).toMatchObject({ id: "R2", status: "proposed", scope: "everywhere", supersedes: ["R1"] });
		expect(r).not.toHaveProperty("alreadyInForce");
		expect(rows(d)).toEqual([
			["R1", "in-force", "steward"],
			["R2", "proposed", "everywhere"],
		]);
		confirmRuling(d, "R2", undefined, NOW);
		expect(rows(d)).toEqual([
			["R1", "retired", "steward"],
			["R2", "in-force", "everywhere"],
		]);
		expect(readRulings(d)[0]).toMatchObject({ retiredHow: "superseded", supersededBy: "R2" });
	});

	test("said again, it is that proposal, not another", () => {
		const d = held();
		again(d, { scope: "everywhere" });
		expect(again(d, { scope: "everywhere" })).toMatchObject({ id: "R2", duplicate: true });
		expect(readRulings(d)).toHaveLength(2);
	});

	test("keeps the held ruling's time bounds, so widening never makes a temporary ruling permanent", () => {
		const d = held({ expires: "2027-01-01", until: "launch", untilClosed: "acme/site#12" });
		expect(again(d, { scope: "everywhere" })).toMatchObject({
			id: "R2",
			expires: "2027-01-01",
			until: "launch",
			untilClosed: "acme/site#12",
		});
	});

	test("a bound the save names wins over the held one", () => {
		const d = held({ expires: "2027-01-01" });
		expect(again(d, { scope: "everywhere", expires: "2027-06-01" })).toMatchObject({ expires: "2027-06-01" });
	});

	test("for another repository stands beside the held one and replaces nothing", () => {
		const d = held({ scope: "repo:acme/site" });
		const r = again(d, { scope: "repo:acme/app" });
		expect(r).toMatchObject({ id: "R2", status: "proposed", scope: "repo:acme/app" });
		expect(r).not.toHaveProperty("supersedes");
		confirmRuling(d, "R2", undefined, NOW);
		expect(rows(d)).toEqual([
			["R1", "in-force", "repo:acme/site"],
			["R2", "in-force", "repo:acme/app"],
		]);
	});

	test("than a pending proposal is filed beside it and replaces it when confirmed; the pending one is not rewritten", () => {
		const d = memStore();
		propose(d, said, NOW);
		const r = again(d, { scope: "everywhere" });
		expect(r).toMatchObject({ id: "R2", scope: "everywhere", supersedes: ["R1"] });
		expect(rows(d)[0]).toEqual(["R1", "proposed", "steward"]);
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

describe("replacing what was held, on the confirm", () => {
	const live = (d: ReturnType<typeof memStore>) =>
		readRulings(d)
			.filter((r) => r.status !== "retired")
			.map((r) => r.id);

	test("a confirm at a scope that does not reach the held one leaves it in force", () => {
		for (const scope of ["steward", "repo:acme/app"]) {
			const d = held({ scope: "repo:acme/site" });
			again(d, { scope: "everywhere" });
			confirmRuling(d, "R2", { scope }, NOW);
			expect(live(d)).toEqual(["R1", "R2"]);
		}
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

	test("when one held in force has no bound, the wider one has none, in either order", () => {
		const bound = { untilClosed: "acme/app#12" };
		for (const d of [two({}, bound), two(bound, {})]) {
			expect(again(d, { scope: "everywhere" })).not.toHaveProperty("untilClosed");
			confirmRuling(d, "R3", undefined, NOW);
			expect(live(d)).toEqual(["R3"]);
		}
	});

	test("held ones with different bounds: only one the wider ruling outlasts is replaced", () => {
		const d = two({ expires: "2027-01-01" }, { untilClosed: "acme/app#12" });
		again(d, { scope: "everywhere" });
		confirmRuling(d, "R3", undefined, NOW);
		expect(live(d)).toEqual(["R2", "R3"]);
	});

	test("a pending proposal with no bound never lifts the bound of a ruling in force", () => {
		const d = held({ scope: "repo:acme/site", expires: "2027-01-01" });
		propose(d, { ...said, opts: { scope: "repo:acme/app" } }, NOW);
		propose(d, { words: said.words, decides: said.decides, opts: { scope: "everywhere" } }, NOW);
		expect(readRulings(d).at(-1)).toMatchObject({ scope: "everywhere", expires: "2027-01-01" });
	});

	test("a wider ruling the save gave a bound does not replace a permanent one", () => {
		const d = held({ scope: "repo:acme/site" });
		again(d, { scope: "everywhere", expires: "2027-06-01" });
		confirmRuling(d, "R2", undefined, NOW);
		expect(live(d)).toEqual(["R1", "R2"]);
		expect(readRulings(d)[1]).not.toHaveProperty("supersedes", ["R1"]);
	});

	test("rewording on the confirm changes nothing about what it covers", () => {
		const d = held({ scope: "repo:acme/site" });
		again(d, { scope: "everywhere" });
		confirmRuling(d, "R2", { decides: "Lead with a picture", scope: "steward" }, NOW);
		expect(live(d)).toEqual(["R1", "R2"]);
	});

	test("widening a pending proposal keeps what that proposal was to replace", () => {
		const d = memStore();
		addInForce(d, { words: "a", decides: "old", source: "chat", how: "x" }, NOW);
		propose(d, { ...said, opts: { supersedes: ["R1"] } }, NOW);
		expect(again(d, { scope: "everywhere" })).toMatchObject({ id: "R3", supersedes: ["R2", "R1"] });
		confirmRuling(d, "R3", undefined, NOW);
		expect(live(d)).toEqual(["R3"]);
	});
});
