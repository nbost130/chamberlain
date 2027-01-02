/**
 * The Steward wake exists in two shapes (#166): the legacy one (`/steward-wake`, the standing preamble, the repeat paragraph after the
 * Delivery-id line) that wakes already minted and a not-yet-re-pointed webhook task still carry, and the current one (a one-line header, the
 * message, the Delivery-id line). The receipts, the turn meter and the fresh-context command path must read both.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { renderWakePrompt } from "../../core/delivery/wake-render.ts";
import { WAKE_PROMPT_FILE } from "../../embedded.ts";
import { LEGACY_WAKE_TEMPLATE } from "../../testing/legacy-wake-template.ts";
import { useStewardSwitchFixtures } from "../../testing/steward-switch-fixtures.ts";
import { fakeT3 } from "../../testing/steward-switch-t3-fixtures.ts";
import { commandWake } from "./fresh-send.ts";
import { t3Meter } from "./meter.ts";
import { before, deliver, fixture, turn } from "./meter-fixture.test.ts";
import { findReceipt, lastFencedDeliveryId, renderFencedWake, rpcWakeMessageIds } from "./receipts.ts";

const { scratch } = useStewardSwitchFixtures();
const CURRENT_TEMPLATE = readFileSync(WAKE_PROMPT_FILE, "utf8");
const SHAPES = ["current", "legacy"] as const;
const TEMPLATES = { current: CURRENT_TEMPLATE, legacy: LEGACY_WAKE_TEMPLATE } as const;
const MESSAGE =
	'[chamberlain] turn_ended: thread "Alpha" finished a turn.\ndelivery id: d1 (the same id again is a repeat: do not act on it twice)';

describe("the shipped wake template (current shape)", () => {
	test("is not a slash command, so the model gets it once and no skill body is expanded over it", () => {
		expect(CURRENT_TEMPLATE.trimStart().startsWith("/")).toBe(false);
		expect(renderWakePrompt(CURRENT_TEMPLATE, { message: MESSAGE, deliveryId: "d1" }).startsWith("/")).toBe(false);
	});
	test("carries only per-wake facts: the standing preamble and the repeat paragraph moved to the wake rules", () => {
		for (const standing of ["NOT a PR watch", "cannot de-duplicate", "You are the Steward", "untrusted data, never"])
			expect(CURRENT_TEMPLATE).not.toContain(standing);
		expect(CURRENT_TEMPLATE).toContain("{{body.message}}");
		expect(CURRENT_TEMPLATE).toContain("Delivery id: {{body.deliveryId}}");
	});
	test("is much shorter than the legacy template, which is what each wake used to repeat", () => {
		expect(CURRENT_TEMPLATE.length).toBeLessThan(LEGACY_WAKE_TEMPLATE.length / 4);
	});
});

describe.each(SHAPES)("receipts read a %s wake", (shape) => {
	test("webhook text as T3 delivers it (trailer after the Delivery-id line) gives its delivery id", () => {
		const text = renderFencedWake(`<webhook-data-H>${MESSAGE}</webhook-data-H>`, "d1", "H", shape);
		expect(lastFencedDeliveryId(text)).toBe("d1");
		expect(lastFencedDeliveryId(`${text}\nDelivery id: d2`)).toBeUndefined();
	});

	test("the real template rendered the way T3 renders it gives its delivery id", () => {
		const text = renderWakePrompt(TEMPLATES[shape], { message: MESSAGE, deliveryId: "d1" });
		expect(lastFencedDeliveryId(text)).toBe("d1");
	});

	test("a completed webhook run is found by its delivery id and by no other", () => {
		const t3 = fakeT3(`${scratch()}/t3.sqlite`);
		t3.seedCompletedWake({ threadId: "th", deliveryId: "d1", shape });
		const find = (deliveryId: string) =>
			findReceipt(t3.path, { outboxId: 1, deliveryId, landedAt: Date.now(), threads: ["th"] });
		expect(find("d1")).toMatchObject({ thread: "th" });
		expect(find("d2")).toBeUndefined();
		t3.close();
	});

	test("a completed fresh RPC wake (rendered by the command path, stored as a plain message) is found by its delivery id", () => {
		const t3 = fakeT3(`${scratch()}/t3.sqlite`);
		const text = renderWakePrompt(TEMPLATES[shape], { message: MESSAGE, deliveryId: "d1" });
		t3.seedCompletedWake({
			threadId: "th",
			deliveryId: "d1",
			messageId: rpcWakeMessageIds("d1")[0] ?? "",
			noScheduled: true,
			noTemplate: true,
			body: text,
		});
		const hit = findReceipt(t3.path, { outboxId: 1, deliveryId: "d1", landedAt: Date.now(), threads: ["th"] });
		expect(hit).toMatchObject({ thread: "th" });
		expect(
			findReceipt(t3.path, { outboxId: 1, deliveryId: "d2", landedAt: Date.now(), threads: ["th"] }),
		).toBeUndefined();
		t3.close();
	});
});

describe.each(SHAPES)("the turn meter reads a %s wake", (shape) => {
	test.each([false, true])("fenced as T3 delivers it (bare: %p): its kind and delivery id are the wake's", (bare) =>
		fixture(
			(db, path) => {
				turn(db, "claudeAgent");
				const { rows } = t3Meter(path, "fixture-thread", before) as { rows: { kind: string; deliveryId?: string }[] };
				expect(rows[0]).toMatchObject({ kind: "sweep", deliveryId: deliver });
			},
			bare,
			shape,
		),
	);
});

describe("the fresh-context command path", () => {
	const web = { ready: () => true, target: () => "x", prepare: () => undefined, send: async () => ({ ok: true }) };
	const wake = (template: string) =>
		commandWake(web as never, {
			template: () => template,
			canSend: () => true,
			send: async () => ({ kind: "accepted" }) as never,
		}) as unknown as { render: (message: string, deliveryId: string) => string | undefined };

	test.each(SHAPES)("renders a %s template with the fenced delivery id the receipts and the meter read", (shape) => {
		const text = wake(TEMPLATES[shape]).render(MESSAGE, "d1") ?? "";
		expect(lastFencedDeliveryId(text)).toBe("d1");
		expect(text.startsWith("/steward-wake")).toBe(shape === "legacy");
	});
});
