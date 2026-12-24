/** Runs the script of the `/open` page (static/open.js) on a fake clock: which tab it closes, and when. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const SOURCE = readFileSync(new URL("./static/open.js", import.meta.url), "utf8");

/** Runs the script; `at` fires a window event at a time, and the result is when the tab closed (undefined: never, within two minutes). */
function closedAt(historyLength: number, at: Record<number, "blur" | "focus"> = {}): number | undefined {
	let now = 0;
	let closed: number | undefined;
	const timers = new Map<number, { due: number; run: () => void }>();
	const listeners: Record<string, (() => void)[]> = { blur: [], focus: [] };
	const window = {
		close: () => {
			closed ??= now;
		},
		addEventListener: (type: string, run: () => void) => listeners[type]!.push(run),
	};
	let id = 0;
	const setTimeout = (run: () => void, ms: number) => {
		timers.set(++id, { due: now + ms, run });
		return id;
	};
	new Function("window", "history", "performance", "setTimeout", "clearTimeout", SOURCE)(
		window,
		{ length: historyLength },
		{ now: () => now },
		setTimeout,
		(t: number) => timers.delete(t),
	);
	for (; now <= 120_000 && closed === undefined; now += 100) {
		const event = at[now];
		if (event) for (const run of listeners[event]!.splice(0)) run();
		for (const [t, { due, run }] of timers)
			if (due <= now) {
				timers.delete(t);
				run();
			}
	}
	return closed;
}

test("closes the tab the link opened, once the app has had time to start", () => {
	expect(closedAt(1)).toBe(3000);
});
test("the app taking the focus does not hold the tab open", () => {
	expect(closedAt(1, { 900: "blur" })).toBe(3000);
});
test("the browser's own question keeps the tab until it is answered, and not for ever", () => {
	expect(closedAt(1, { 200: "blur", 9000: "focus" })).toBe(12_000);
	expect(closedAt(1, { 200: "blur" })).toBe(30_200);
});
test("never closes a tab that has a history", () => {
	expect(closedAt(2)).toBeUndefined();
});
