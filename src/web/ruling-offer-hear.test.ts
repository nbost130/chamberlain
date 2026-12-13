/**
 * The page hears the principal's own words for the ruling auto-offer (#178): an answer's note (when no ruling was saved with it) and a
 * Direction's text. Off, nothing is kept. Hearing only writes the words for the daemon's pass; it never files a question or saves a ruling.
 */
import { describe, expect, test } from "bun:test";
import { TOKEN_HEADER } from "../core/ops/capability.ts";
import { HEARD_KEY, type Heard } from "../core/ops/ruling-offer.ts";
import { readRulings } from "../core/ops/rulings.ts";
import { HOST, ORIGIN, useRulingOfferFixtures } from "../testing/web-ruling-offer-fixtures.ts";

const { setup } = useRulingOfferFixtures();
type S = ReturnType<typeof setup>;

const post = (s: S, path: string, body: unknown) =>
	s.app.fetch(
		new Request(`${ORIGIN}${path}`, {
			method: "POST",
			headers: {
				host: HOST,
				origin: ORIGIN,
				[TOKEN_HEADER]: s.page,
				"content-type": "application/json",
				"x-decision-queue": "1",
			},
			body: JSON.stringify(body),
		}),
	);
const heard = (s: S) => (s.store.state.get<Heard[]>(HEARD_KEY) ?? []).map((h) => [h.from, h.words, h.item, h.repo]);

test("shadow or live: an answer's note is heard, with its item and repo; nothing is filed or saved", async () => {
	const s = setup("shadow");
	expect((await post(s, "/api/items/Q-repo1/answer", { choice: 0, note: "From now on always squash" })).status).toBe(
		200,
	);
	expect(heard(s)).toEqual([["answer-note", "From now on always squash", "Q-repo1", "acme/site"]]);
	expect(readRulings(s.store)).toEqual([]);
});

test("a note that rides with a saved ruling is not heard again (it is already the principal's ruling)", async () => {
	const s = setup("live");
	await post(s, "/api/items/Q-plain/answer", { choice: 0, note: "always", saveRuling: true });
	expect(heard(s)).toEqual([]);
	expect(readRulings(s.store)).toHaveLength(1);
});

test("a Direction's text is heard", async () => {
	const s = setup("live");
	expect((await post(s, "/api/items/Q-plain/direction", { note: "Never deploy on Fridays" })).status).toBe(200);
	expect(heard(s)).toEqual([["direction", "Never deploy on Fridays", "Q-plain", undefined]]);
});

test("off (the default): no note or Direction is kept", async () => {
	const s = setup();
	await post(s, "/api/items/Q-repo1/answer", { choice: 0, note: "From now on always squash" });
	await post(s, "/api/items/Q-plain/direction", { note: "Never deploy on Fridays" });
	expect(s.store.state.get(HEARD_KEY)).toBeUndefined();
});

describe("the words are heard whole or not at all, on both paths (the note's own limit)", () => {
	const NOTE_MAX = 4000;
	const words = (n: number) => `From now on always ${"squash ".repeat(n)}`.slice(0, n);
	for (const [path, from, body] of [
		["/api/items/Q-repo1/answer", "answer-note", (note: string) => ({ choice: 0, note })],
		["/api/items/Q-repo1/direction", "direction", (note: string) => ({ note })],
	] as const)
		for (const n of [NOTE_MAX, NOTE_MAX + 1, NOTE_MAX + 32])
			test(`${from}, ${n} characters: ${n <= NOTE_MAX ? "heard whole" : "not heard at all, never cut"}`, async () => {
				const s = setup("live");
				const note = words(n);
				expect(note).toHaveLength(n);
				expect((await post(s, path, body(note))).status).toBe(200);
				expect(heard(s).map(([f, w]) => [f, w])).toEqual(n <= NOTE_MAX ? [[from, note]] : []);
			});
});
