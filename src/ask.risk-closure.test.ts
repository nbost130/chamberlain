/** ask (#177, closure rulings): an outright ask to merge, approve, release or deploy needs a declaration, and asking an open question again by its id replaces it. */
import { describe, expect, test } from "bun:test";
import { fileQuestion } from "./ask.ts";
import { parseAsk } from "./ask-parse.ts";
import { getQuestion, isUrgent, type Question, questionStates } from "./core/items/questions.ts";
import { openStore } from "./core/store/sqlite-store.ts";
import { dbPath, type Store } from "./core/store/store.ts";
import { base, ID, mk, NOW, refuses } from "./testing/ask-fixtures.ts";
import { useCoreMigrateFixtures } from "./testing/core-migrate-fixtures.ts";
import { declaration, RISK_LOW } from "./testing/risk-fixtures.ts";
import { memStore } from "./testing/store.ts";

const { world } = useCoreMigrateFixtures();
const REFUSED =
	'ask: this is an approval (it asks to merge, approve, release or deploy), so it needs a "risk" declaration';

const ASKS = [
	{ title: "Approve the release of v0.7?" },
	{ title: "Deploy `main` to production?" },
	{ title: "What now?", context: "- CI is green.\n- Merge PR #179?" },
	{ context: "- Should I merge #179? It is green." },
	{ context: "- OK to approve merging PR 179?" },
	{ context: "- Release v0.7 today?" },
	{ context: "- Should feat/risk-radar be merged?" },
	{ context: "- Is PR #179 ready to merge?" },
	{ context: "- Can I deploy 1a2b3c4d?" },
];
const BACKGROUND = [
	{ context: "- PR #179 merged yesterday.\n- Which colour?" },
	{ context: "- We will deploy v0.7 after this. Which header?" },
	{ context: "- Did issue #125 come up in review?" },
	{ context: "- Should the release notes for v0.7 list authors?" },
	{ title: "Approve the new logo?" },
];

describe("an outright ask to merge, approve, release or deploy a PR or ref", () => {
	test("is refused without a declaration, though it has no approval tag", () => {
		for (const over of ASKS) refuses(over, REFUSED);
	});
	test("a mention in background context needs none", () => {
		for (const over of BACKGROUND) expect(mk(over)).not.toHaveProperty("risk");
	});
	test("is accepted with one", () => {
		for (const over of ASKS) expect(mk({ ...over, risk: RISK_LOW }).risk).toEqual(RISK_LOW);
	});
});

const OPTIONS = [
	{ label: "Ship", tradeoffs: { speed: "high", safety: "low" } },
	{ label: "Wait", tradeoffs: { speed: "low", safety: "high" } },
];
const first = { ...base, title: "Ship it?", options: OPTIONS, tag: "Approval", risk: declaration({ undo: "high" }) };
const FIRST_REC = { action: "reject", why: "Cannot be undone" };
const NEXT = declaration({ blast: "medium" });

const ask = (store: Store, over: Record<string, unknown>, revising = false): { item: Question } | { error: string } =>
	fileQuestion(
		store,
		parseAsk({ ...first, ...over }, ID, NOW, () => {}),
		revising,
	);
const filed = (over: Record<string, unknown> = {}) => {
	const store = memStore();
	ask(store, { recommendation: FIRST_REC, ...over });
	return store;
};
const row = (store: Store) => store.items.get("queue", ID)!.payload;

describe("asking an open question again by its id", () => {
	test("replaces the declaration and the recommendation; nothing of the old ones is left", () => {
		const store = filed();
		const rec = { action: "modify", why: "Now guarded", modify: "Keep the flag" };
		expect(ask(store, { risk: declaration({ evidence: "high" }), recommendation: rec }, true)).toHaveProperty("item");
		expect(getQuestion(store, ID)).toMatchObject({ risk: declaration({ evidence: "high" }), recommendation: rec });
		expect(JSON.stringify(row(store))).not.toContain("undo is high");
		expect(JSON.stringify(row(store))).not.toContain(FIRST_REC.why);
	});
	test("a recommendation left off is removed; urgency is never lowered", () => {
		const store = filed();
		ask(store, { risk: NEXT, urgent: false }, true);
		expect(row(store).risk).toEqual(NEXT);
		expect(row(store)).not.toHaveProperty("recommendation");
		expect(isUrgent(getQuestion(store, ID)!)).toBe(true);
	});
	test("a question filed as not urgent goes urgent when the new declaration is flagged", () => {
		const store = memStore();
		ask(store, { tag: undefined, title: "Pick", risk: NEXT, urgent: false });
		const again = { tag: undefined, title: "Pick", risk: declaration({ undo: "high" }), recommendation: FIRST_REC };
		expect(ask(store, again, true)).toMatchObject({ raised: true });
		expect(getQuestion(store, ID)!.urgent).not.toBe(false);
	});
	test("changes only those two: other words or options, a dropped declaration, an unknown or closed id are refused", () => {
		const store = filed();
		for (const over of [{ title: "Ship two?" }, { context: "- b" }, { tag: "Review" }, { options: ["A", "B"] }])
			expect(ask(store, { ...over, recommendation: FIRST_REC }, true)).toEqual({
				error: expect.stringMatching(/changes only "risk" and "recommendation"/),
			});
		const link = [{ type: "link", url: "https://github.com/acme/app/pull/42" }];
		const bare = { tag: undefined, title: "Pick", evidence: link };
		const linked = memStore();
		ask(linked, { ...bare, risk: NEXT });
		expect(ask(linked, { ...bare, evidence: [], risk: undefined }, true)).toEqual({
			error: expect.stringContaining('send "risk"'),
		});
		expect(row(linked).risk).toEqual(NEXT);
		expect(ask(memStore(), { recommendation: FIRST_REC }, true)).toMatchObject({
			error: expect.stringContaining("no open question"),
		});
		store.items.resolve("queue", ID);
		expect(ask(store, { recommendation: FIRST_REC }, true)).toHaveProperty("error");
		expect(row(store).risk).toEqual(declaration({ undo: "high" }));
	});
	test("without an id it stays a no-op, as before", () => {
		const store = filed();
		ask(store, { risk: NEXT });
		expect(row(store).risk).toEqual(declaration({ undo: "high" }));
	});
});

test('the ask command takes the "id" and replaces the declaration on that question, filing no second one', async () => {
	const { conf, state } = world();
	const run = async (over: Record<string, unknown>) => {
		const raw = { ...base, urgent: false, ...over };
		const p = Bun.spawn([process.execPath, new URL("./ask.ts", import.meta.url).pathname, JSON.stringify(raw)], {
			env: { ...process.env, CHAMBERLAIN_CONF: conf, CHAMBERLAIN_STATE: state },
			stderr: "pipe",
			stdout: "pipe",
		});
		const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
		return { out, code };
	};
	const id = (await run({ risk: RISK_LOW })).out.split(" ")[0]!;
	const again = await run({ id, risk: NEXT });
	expect(again).toEqual({
		code: 0,
		out: `${id} (risk declaration and recommendation replaced; no new notification)\n`,
	});
	const store = openStore(dbPath(state));
	try {
		expect([...questionStates(store).values()].map((q) => [q.id, q.risk])).toEqual([[id, NEXT]]);
	} finally {
		store.close();
	}
});
