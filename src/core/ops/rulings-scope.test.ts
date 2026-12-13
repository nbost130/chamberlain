/**
 * Ruling scope (#178): steward < repo < everywhere. Widening needs the principal's own act (a page tap, or --stated-in-chat with their quoted
 * words); the Steward may propose a scope but never widen one; the Decisions view's key may reach a repo but not everywhere. Narrowing is
 * always allowed. `rulings --for` renders exactly the rulings that reach a target.
 */
import { describe, expect, test } from "bun:test";
import { memStore } from "../../testing/store.ts";
import { parseScopeArgs } from "./ruling.ts";
import { addInForce, propose, readRulings } from "./rulings.ts";
import { confirmRuling, scopeRuling } from "./rulings-change.ts";
import { parseForArgs, parseHeardArgs } from "./rulings-cli.ts";
import { renderFor, rulingsFor } from "./rulings-read.ts";
import { checkScopeChange, parseScope, parseUntilClosed, reaches, widens } from "./rulings-scope.ts";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const clock = () => NOW;
const chat = (
	store: ReturnType<typeof memStore>,
	decides: string,
	scope?: string,
	who: { by?: "owner" | "steward" | "view"; quoted?: string } = {},
) =>
	addInForce(
		store,
		{
			words: decides,
			decides,
			source: "chat",
			how: "stated in chat",
			opts: scope ? { scope: parseScope(scope) } : {},
			...who,
		},
		clock,
	);

describe("parsing and order", () => {
	test("steward, everywhere, repo:o/n and a bare o/n parse; anything else is refused", () => {
		expect(parseScope("steward")).toBe("steward");
		expect(parseScope("everywhere")).toBe("everywhere");
		expect(parseScope("repo:acme/site")).toBe("repo:acme/site");
		expect(parseScope("acme/site")).toBe("repo:acme/site");
		for (const bad of ["", "nowhere", "repo:", "acme", 3]) expect(() => parseScope(bad)).toThrow();
	});
	test("widening: steward to a repo, a repo to everywhere, one repo to another; narrowing is not", () => {
		expect(widens("steward", "repo:a/b")).toBe(true);
		expect(widens("repo:a/b", "everywhere")).toBe(true);
		expect(widens("repo:a/b", "repo:c/d")).toBe(true);
		expect(widens("everywhere", "steward")).toBe(false);
		expect(widens("repo:a/b", "steward")).toBe(false);
		expect(widens("steward", "steward")).toBe(false);
	});
	test("until-closed takes owner/repo#n only", () => {
		expect(parseUntilClosed("acme/site#12")).toBe("acme/site#12");
		for (const bad of ["acme/site", "#12", "acme#12", "acme/site#x"]) expect(() => parseUntilClosed(bad)).toThrow();
	});
});

describe("who may widen", () => {
	test("the matrix: the owner anything (quoted words must not be empty), the view key and the Steward nothing", () => {
		expect(checkScopeChange("steward", "everywhere", { by: "owner" })).toBe("everywhere");
		expect(checkScopeChange("steward", "everywhere", { by: "owner", quoted: "always use bun" })).toBe("everywhere");
		expect(() => checkScopeChange("steward", "everywhere", { by: "owner", quoted: "  " })).toThrow(/quoted/);
		// The view key is treated as the Steward for anything in force: it proposes (src/web/app-answer.ts), it never widens.
		expect(() => checkScopeChange("steward", "repo:a/b", { by: "view" })).toThrow(/not widen/);
		expect(() => checkScopeChange("steward", "everywhere", { by: "view" })).toThrow(/not widen/);
		expect(() => checkScopeChange("steward", "repo:a/b", { by: "steward" })).toThrow(
			/may propose a scope but not widen/,
		);
		expect(checkScopeChange("everywhere", "steward", { by: "steward" })).toBe("steward");
		expect(checkScopeChange("everywhere", "repo:a/b", { by: "view" })).toBe("repo:a/b");
	});

	test("the Steward recording a ruling in force that reaches everywhere, without their words, is refused and nothing is written", () => {
		const store = memStore();
		expect(() => chat(store, "Always use bun", "everywhere")).toThrow(/may propose a scope but not widen/);
		expect(readRulings(store)).toEqual([]);
	});

	test("--stated-in-chat with their quoted words puts it in force everywhere, and the history says how", () => {
		const store = memStore();
		const r = chat(store, "Always use bun", "everywhere", { by: "owner", quoted: "from now on always use bun" });
		expect([r.status, r.scope]).toEqual(["in-force", "everywhere"]);
		expect(r.history?.[0]?.what).toContain("scope everywhere");
	});

	test("the Steward may propose any scope (a proposal reaches no one); the principal's confirm puts it in force there", () => {
		const store = memStore();
		const p = propose(
			store,
			{ words: "squash every PR", decides: "Squash every PR", opts: { scope: "repo:acme/site" } },
			clock,
		);
		expect([p.status, p.scope]).toEqual(["proposed", "repo:acme/site"]);
		expect(rulingsFor(readRulings(store), "acme/site", NOW)).toEqual([]);
		const c = confirmRuling(store, p.id, undefined, clock);
		expect([c.status, c.scope]).toEqual(["in-force", "repo:acme/site"]);
	});

	test("ruling scope: the Steward may narrow, may not widen; with quoted words it widens; each change leaves a history line", () => {
		const store = memStore();
		const r = chat(store, "Never merge on Friday", "everywhere", { by: "owner", quoted: "never merge on a Friday" });
		const narrowed = scopeRuling(store, r.id, { scope: "acme/site", by: "steward" }, clock);
		expect(narrowed.scope).toBe("repo:acme/site");
		expect(() => scopeRuling(store, r.id, { scope: "everywhere", by: "steward" }, clock)).toThrow(/not widen/);
		expect(readRulings(store)[0]!.scope).toBe("repo:acme/site");
		const wide = scopeRuling(store, r.id, { scope: "everywhere", by: "owner", quoted: "everywhere, I said" }, clock);
		expect(wide.scope).toBe("everywhere");
		const lines = (wide.history ?? []).map((h) => h.what);
		expect(lines).toContain("scope everywhere -> repo:acme/site, by steward");
		expect(lines).toContain('scope repo:acme/site -> everywhere, by owner (their words: "everywhere, I said")');
	});

	test("the CLI's scope words: --stated-in-chat needs their words", () => {
		expect(parseScopeArgs(["R3", "everywhere"])).toEqual({ id: "R3", scope: "everywhere" });
		expect(parseScopeArgs(["R3", "everywhere", "--stated-in-chat", "my words"])).toEqual({
			id: "R3",
			scope: "everywhere",
			quoted: "my words",
		});
		expect(() => parseScopeArgs(["R3", "everywhere", "--stated-in-chat", " "])).toThrow();
		expect(() => parseScopeArgs(["3", "everywhere"])).toThrow();
	});

	const wideProposal = (store: ReturnType<typeof memStore>) =>
		propose(store, { words: "Rebase daily", decides: "Rebase daily", opts: { scope: "everywhere" } }, clock);

	test("restating a proposal for everywhere: the Steward alone may not put it in force there; nothing is written", () => {
		const store = memStore();
		const p = wideProposal(store);
		expect(() => chat(store, "Rebase daily")).toThrow(/not widen/);
		expect(() => chat(store, "Rebase daily", undefined, { by: "view" })).toThrow(/not widen/);
		expect(readRulings(store).map((r) => [r.id, r.status, r.scope])).toEqual([[p.id, "proposed", "everywhere"]]);
	});

	test("from chat, their words for the rule are not words for its reach: the guessed scope must be given again", () => {
		const store = memStore();
		const p = wideProposal(store);
		const quoted = { by: "owner" as const, quoted: "rebase daily" };
		expect(() => chat(store, "Rebase daily", undefined, quoted)).toThrow(/Steward guessed/);
		expect(readRulings(store)[0]?.status).toBe("proposed");
		const kept = chat(store, "Rebase daily", "steward", quoted);
		expect([kept.id, kept.status, kept.scope]).toEqual([p.id, "in-force", "steward"]);
	});

	test("a page tap (the owner, no quote) puts the proposal in force at the scope it showed", () => {
		const store = memStore();
		wideProposal(store);
		const r = chat(store, "Rebase daily", undefined, { by: "owner" });
		expect([r.status, r.scope]).toEqual(["in-force", "everywhere"]);
	});

	test("saving the same words for another repository adds a ruling there; the one in force for the first stays put", () => {
		const store = memStore();
		const owner = { by: "owner" as const };
		const a = chat(store, "Photos first", "repo:acme/site", owner);
		const b = chat(store, "Photos first", "repo:acme/api", owner);
		expect(b.id).not.toBe(a.id);
		expect(readRulings(store).map((r) => [r.id, r.scope])).toEqual([
			[a.id, "repo:acme/site"],
			[b.id, "repo:acme/api"],
		]);
		expect(chat(store, "Photos first", "repo:acme/site", owner).id).toBe(a.id);
	});

	test("promotion authorizes the scope it puts in force: restating the proposal's own guessed scope is still a widening from the Steward", () => {
		for (const guess of ["repo:acme/site", "everywhere"]) {
			const store = memStore();
			const p = propose(store, { words: "Squash", decides: "Squash", opts: { scope: parseScope(guess) } }, clock);
			for (const by of ["steward", "view"] as const)
				expect(() => chat(store, "Squash", guess, { by })).toThrow(/not widen/);
			expect(readRulings(store).map((r) => [r.id, r.status, r.scope])).toEqual([[p.id, "proposed", guess]]);
			const r = chat(store, "Squash", guess, { by: "owner" });
			expect([r.id, r.status, r.scope]).toEqual([p.id, "in-force", guess]);
		}
	});

	test("a repo scope matches whatever its capitals: a case-only restatement is the same ruling, and keeps its display form", () => {
		const store = memStore();
		const owner = { by: "owner" as const };
		const a = chat(store, "Photos first", "repo:Acme/Site", owner);
		const b = chat(store, "Photos first", "repo:acme/site", owner);
		expect(b.id).toBe(a.id);
		expect(readRulings(store).map((r) => [r.id, r.status, r.scope, r.history?.length])).toEqual([
			[a.id, "in-force", "repo:Acme/Site", 1],
		]);
	});

	test("an expired ruling keeps its scope: a change is refused", () => {
		const store = memStore();
		const r = addInForce(
			store,
			{ words: "Freeze", decides: "Freeze", source: "chat", how: "stated in chat", opts: { expires: "2026-12-01" } },
			clock,
		);
		const later = () => Date.parse("2026-12-03T00:00:00Z");
		expect(() => scopeRuling(store, r.id, { scope: "steward", by: "owner" }, later)).toThrow(/expired/);
	});
});

describe("rulings --for", () => {
	const setup = () => {
		const store = memStore();
		const owner = { by: "owner" as const };
		chat(store, "Steward-only rule");
		chat(store, "Site rule", "repo:acme/site", owner);
		chat(store, "API rule", "repo:acme/api", owner);
		chat(store, "Global rule", "everywhere", owner);
		const p = propose(
			store,
			{ words: "proposed global", decides: "Proposed global", opts: { scope: "everywhere" } },
			clock,
		);
		return { list: readRulings(store), proposed: p.id };
	};
	test("a repository gets everywhere's rulings and its own; never the Steward's, another repo's, or a proposal", () => {
		const { list } = setup();
		expect(rulingsFor(list, "acme/site", NOW).map((r) => r.decides)).toEqual(["Site rule", "Global rule"]);
		expect(rulingsFor(list, "everywhere", NOW).map((r) => r.decides)).toEqual(["Global rule"]);
		expect(reaches("steward", "everywhere")).toBe(false);
	});
	test("--render: a heading and one cite line each, with the scope mark; none says so", () => {
		const { list } = setup();
		const out = renderFor(list, "acme/site", NOW);
		expect(out.split("\n")).toEqual([
			"Standing rulings for acme/site (from the principal; cite each by its ID):",
			"- R2: Site rule [repo:acme/site]",
			"- R4: Global rule [everywhere]",
		]);
		expect(renderFor([], "acme/site", NOW)).toBe("No standing rulings reach acme/site.");
	});
	test("the CLI's arguments: a target and one output, or a refusal", () => {
		expect(parseForArgs(["--for", "acme/site", "--render"])).toEqual({ target: "acme/site", as: "render" });
		expect(parseForArgs(["--for", "everywhere", "--json"])).toEqual({ target: "everywhere", as: "json" });
		expect(() => parseForArgs(["--render"])).toThrow();
		expect(() => parseForArgs(["--for", "acme/site"])).toThrow();
		expect(() => parseForArgs(["--for", "acme/site", "--render", "--x"])).toThrow();
	});
	test("heard: the words as one argument, and where they were said", () => {
		expect(parseHeardArgs(["always squash", "--repo", "acme/site", "--item", "Q-1"], NOW)).toEqual({
			t: NOW,
			words: "always squash",
			from: "relayed",
			repo: "acme/site",
			item: "Q-1",
		});
		expect(() => parseHeardArgs([], NOW)).toThrow();
		expect(() => parseHeardArgs(["a", "b"], NOW)).toThrow();
		expect(() => parseHeardArgs(["a", "--repo", "everywhere"], NOW)).toThrow();
	});
});
