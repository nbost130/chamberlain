import { expect, test } from "bun:test";
import { readCards } from "../adapters/t3/projection.ts";
import { cardsFrom } from "../adapters/t3/wait-cards.ts";
import { cardWaitOf, holdCard } from "../core/items/card-hold.ts";
import { getQuestion, QUEUE } from "../core/items/questions.ts";
import { run, settle } from "../testing/inline-dom.ts";
import { memStore } from "../testing/store.ts";
import { webPage } from "../testing/web-parity-fixtures.ts";
import { type AppDeps, cardView, view } from "./app-ctx.ts";

const at = { thread: "Build", server: "main", threadId: "test-thread" };
const scope = { server: at.server, canAnswer: true, thread: { id: at.threadId, title: at.thread } };
const approval = (prompt?: string) => ({
	type: "approval_request",
	status: "waiting",
	requestId: "test-approval",
	requestKind: "command",
	prompt,
	label: prompt,
});

test("mirrors and held pointers share an assessment, and the pointer never carries the command", async () => {
	const command = "rm -rf synthetic-build";
	const native = approval(command);
	const mirror = cardView({} as AppDeps, cardsFrom(scope, [native])[0]!);
	const store = memStore();
	const wait = readCards([native], at.threadId).cards[0]!;
	const held = holdCard(store, cardWaitOf(wait, at));
	const pointer = view({} as AppDeps, getQuestion(store, held.item)!);
	expect(mirror).toHaveProperty("riskView.flagged", true);
	expect(pointer).toHaveProperty("riskView", Reflect.get(mirror, "riskView"));
	expect(pointer).toHaveProperty("recommendation.action", "modify");
	expect(JSON.stringify(pointer)).not.toContain(command);
	expect(JSON.stringify(held.question)).not.toContain(command);
	expect(mirror.command).toBe(command);
	const pointerPage = await webPage({ items: [pointer] }, `/item/${pointer.id}`);
	expect(pointerPage).toContain("RISK FROM THE APPROVAL REQUEST");
	expect(pointerPage).toContain("RECOMMENDATION");
	expect(pointerPage).not.toContain(command);
});

test("missing command evidence is explicit and appears on the full and inline mirrored cards", async () => {
	const card = cardView({} as AppDeps, cardsFrom(scope, [approval()])[0]!);
	expect(card).toHaveProperty("riskView.flagged", true);
	expect(card).toHaveProperty("recommendation.action", "modify");
	const html = await webPage({ items: [], cards: [card] }, "/");
	expect(html).toContain("Risk radar");
	expect(html).toContain("unknown");
	const dq = run(() => ({ items: [], cards: [card] }), { src: "http://queue.test/inline.js?view=decisions&k=k" });
	await settle();
	expect(dq.all((e) => e.className === "dq-risk-list")[0]?.textContent).toContain("unknown");
});

test("a known directory read stays unflagged, but a compound request or full access needs review", () => {
	const cases = [
		{ native: approval("pwd"), flagged: false },
		{ native: approval("pwd; printf example"), flagged: true },
		{ native: { ...approval("pwd"), fullAccessOverride: true }, flagged: true },
	];
	for (const { native, flagged } of cases) {
		const card = cardView({} as AppDeps, cardsFrom(scope, [native])[0]!);
		expect(card).toHaveProperty("riskView.flagged", flagged);
		expect(card.recommendation?.action).toBe(flagged ? "modify" : undefined);
	}
});

test("an older held pointer gets an unknown assessment and hides its old command label", () => {
	const store = memStore();
	const { item } = holdCard(store, { ...at, type: "approval_request", requestId: "old", label: "old-command-label" });
	store.items.patch(QUEUE, item, { risk: undefined, recommendation: undefined });
	const pointer = view({} as AppDeps, getQuestion(store, item)!);
	expect(pointer).toHaveProperty("riskView.flagged", true);
	expect(pointer.riskView?.axes.find((axis) => axis.key === "undo")?.level).toBe("unknown");
	expect(pointer.context).not.toContain("old-command-label");
});

test("an open pointer shows newer command evidence from its matching mirror card", () => {
	const store = memStore();
	const read = readCards([approval("pwd")], at.threadId);
	const { item } = holdCard(store, cardWaitOf(read.cards[0]!, at));
	const pointer = getQuestion(store, item)!;
	const cards = cardsFrom(scope, [approval("rm -rf synthetic-build")]);
	const [other] = cardsFrom({ ...scope, thread: { ...scope.thread, id: "other-thread" } }, [approval("pwd")]);
	const deps: AppDeps = {
		...({} as AppDeps),
		mirror: {
			list: () => [other!, ...cards],
			answer: async () => ({ status: 403, body: {} }),
		},
	};
	expect(view(deps, pointer)).toHaveProperty("riskView.flagged", true);
	expect(view({} as AppDeps, pointer)).toHaveProperty("riskView.flagged", false);
});
