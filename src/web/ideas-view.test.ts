import { expect, test } from "bun:test";
import { closeQuestionQuietly } from "../core/items/question-close.ts";
import { askQuestion, getQuestion, QUEUE } from "../core/items/questions.ts";
import { newToken } from "../core/ops/capability.ts";
import { readRulings } from "../core/ops/rulings.ts";
import { useWebQueueActionsFixtures } from "../testing/web-queue-actions-fixtures.ts";
import { item, page } from "../testing/web-queue-actions-view-fixtures.ts";

const { setup, question, T0, wakes } = useWebQueueActionsFixtures();

test("the full page keeps Ideas and Waiting in separate counted lists", async () => {
	const p = await page(() => ({
		items: [item("Q-wait", { title: "Waiting question" })],
		ideas: [item("Q-idea", { kind: "idea", urgent: false, title: "Idea to review" })],
	}));
	expect(p.html()).toContain('data-list="waiting" aria-pressed="true">Waiting 1');
	expect(p.html()).toContain('data-list="ideas" aria-pressed="false">Ideas 1');
	expect(p.html()).toContain("Waiting question");
	expect(p.html()).not.toContain("Idea to review");
	await p.tap({ list: "ideas" });
	expect(p.html()).toContain('data-list="ideas" aria-pressed="true">Ideas 1');
	expect(p.html()).toContain("Idea to review");
	expect(p.html()).toContain("not urgent");
	expect(p.html()).not.toContain("Waiting question");
	await p.tap({ list: "waiting" });
	expect(p.html()).toContain("Waiting question");
});

test("the page and the view key read a legacy idea as silent and can record its approval", async () => {
	const sent: string[] = [];
	const s = setup({ sent });
	const idea = question("Q-idea", {
		kind: "idea",
		context: "Blocked by: example/project#4",
		options: [{ label: "Approve", route: "thread", relay: "Start the work" }, { label: "Decline" }],
	});
	s.store.items.observe({
		source: QUEUE,
		kind: "question",
		dedupKey: idea.id,
		mode: "silenced",
		payload: idea,
		now: T0,
	});
	askQuestion(s.store, question("Q-wait"), T0);
	const key = newToken();
	s.cap.state.viewKey = key;
	const queue = await s.call("GET", "/api/queue", { origin: "null", key });
	expect(queue.status).toBe(200);
	expect(await queue.json()).toMatchObject({
		items: [expect.objectContaining({ id: "Q-wait" })],
		ideas: [expect.objectContaining({ id: "Q-idea", urgent: false })],
	});
	expect(s.app.openCount()).toBe(1);
	const route = "/api/items/Q-idea/answer";
	const everywhere = { choice: 0, saveRuling: true, rulingWording: "x", rulingScope: "everywhere" };
	// The view key's save reaching everywhere is only a proposal: in force only once the full page confirms it.
	expect((await s.call("POST", route, { origin: "null", key, body: everywhere })).status).toBe(200);
	expect(readRulings(s.store).map((r) => [r.status, r.scope])).toEqual([["proposed", "everywhere"]]);
	expect(getQuestion(s.store, idea.id)?.answer).toMatchObject({ label: "Approve", key: "view" });
	expect(sent).toEqual([]);
	expect(wakes(s)[0]?.message).toContain("file an issue and link any predecessor as blocked-by");
	expect(wakes(s)[0]?.message).toContain(idea.context);
});

test("the full page keeps Reviews out of the Waiting list and its count", async () => {
	const p = await page(() => ({
		items: [item("Q-wait", { title: "Waiting question" })],
		reviews: [item("Q-rev", { kind: "review", urgent: false, title: "Daily review of merged work" })],
	}));
	expect(p.html()).toContain('data-list="waiting" aria-pressed="true">Waiting 1');
	expect(p.html()).toContain('data-list="reviews" aria-pressed="false">Reviews 1');
	expect(p.html()).not.toContain("Daily review of merged work");
	await p.tap({ list: "reviews" });
	expect(p.html()).toContain("Daily review of merged work");
	expect(p.html()).not.toContain("Waiting question");
});

test("a review is served in its own list and counted apart from the decisions waiting", async () => {
	const s = setup({ sent: [] });
	askQuestion(s.store, question("Q-wait"), T0);
	askQuestion(s.store, question("Q-rev", { kind: "review", urgent: false, title: "Daily review of merged work" }), T0);
	const key = newToken();
	s.cap.state.viewKey = key;
	const queue = await s.call("GET", "/api/queue", { origin: "null", key });
	expect(await queue.json()).toMatchObject({
		items: [expect.objectContaining({ id: "Q-wait" })],
		reviews: [expect.objectContaining({ id: "Q-rev", kind: "review" })],
	});
	expect(s.app.openCount()).toBe(1);
	expect(s.app.reviewCount()).toBe(1);
});

test("an answer, a direction or a dismissal that lost a race with a quiet close is refused and leaves no claim, wake or ruling", async () => {
	for (const [route, body] of [
		["answer", { choice: 0, saveRuling: true, rulingWording: "x", rulingScope: "steward" }],
		["direction", { note: "go with A" }],
		["dismiss", {}],
	] as const) {
		const s = setup({ sent: [] });
		askQuestion(s.store, question("Q-race1"), T0);
		const key = newToken();
		s.cap.state.viewKey = key;
		// The close commits in the gap after the page read the question as open and before its claim transaction.
		const real = s.store.tx.bind(s.store);
		let closing = false;
		s.store.tx = ((fn: () => unknown) => {
			if (!closing) {
				closing = true;
				closeQuestionQuietly(s.store, "Q-race1", { how: "Answered in the thread", now: new Date(T0) });
			}
			return real(fn);
		}) as typeof s.store.tx;
		const r = await s.call("POST", `/api/items/Q-race1/${route}`, { origin: "null", key, body });
		expect(r.status).toBe(409);
		expect(getQuestion(s.store, "Q-race1")).toMatchObject({ status: "dismissed" });
		expect(getQuestion(s.store, "Q-race1")?.answer).toBeUndefined();
		expect(readRulings(s.store)).toEqual([]);
	}
});

test("Accept all on the Reviews tab accepts the reviews listed there at once, with no review step", async () => {
	const p = await page(
		() => ({
			items: [],
			reviews: [
				item("Q-rev", { kind: "review", urgent: false, title: "Daily review of merged work", batchable: true }),
			],
		}),
		{ reply: (_path, body) => ({ json: { answered: body.ids, skipped: [] } }) },
	);
	await p.tap({ list: "reviews" });
	await p.tap({ act: "accept-all" });
	expect(p.calls).toEqual([{ path: "/api/accept-all", body: { ids: ["Q-rev"] } }]);
	expect(p.html()).not.toContain('role="dialog"');
	expect(p.toast.textContent).toBe("Accepted 1.");
});
