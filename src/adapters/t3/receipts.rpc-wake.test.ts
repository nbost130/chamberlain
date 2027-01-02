/**
 * A wake sent over RPC (fresh-send.ts) is a plain user message, not a scheduled-task one. Its receipt must still be found, or a finished
 * wake stays eligible for transfer and a Steward switch replays it to the next Steward (#151).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { renderWakePrompt } from "../../core/delivery/wake-render.ts";
import { commitSwitch } from "../../core/steward/steward-commit.ts";
import { evidencePass } from "../../core/steward/steward-evidence.ts";
import { prepareSwitch } from "../../core/steward/steward-prepare.ts";
import { transferPass } from "../../core/steward/steward-transfer.ts";
import { WAKE_PROMPT_FILE } from "../../embedded.ts";
import { useStewardSwitchFixtures } from "../../testing/steward-switch-fixtures.ts";
import { fakeT3 } from "../../testing/steward-switch-t3-fixtures.ts";
import { findReceipt, rpcWakeMessageIds } from "./receipts.ts";

const { scratch, confWorld, memStoreSeeded, writeSwitchRefs, deliverAndLedger, fakeClock } = useStewardSwitchFixtures();
const template = readFileSync(WAKE_PROMPT_FILE, "utf8");

const finder = (path: string) => (o: { outboxId: number; deliveryId: string; landedAt: number; threads?: string[] }) =>
	findReceipt(path, { ...o });

/** The completed run of a fresh wake as the RPC send leaves it: no scheduled-task id, the message id its delivery id fixes. */
const seedRpcWake = (
	t3: ReturnType<typeof fakeT3>,
	threadId: string,
	deliveryId: string,
	over: { messageId?: string; text?: string } = {},
) =>
	t3.seedCompletedWake({
		threadId,
		deliveryId,
		messageId: over.messageId ?? rpcWakeMessageIds(deliveryId)[0] ?? "",
		noScheduled: true,
		noTemplate: true,
		body: over.text ?? renderWakePrompt(template, { message: "[chamberlain] digest: x", deliveryId }),
	});

describe("receipts for a wake sent over RPC", () => {
	test("a completed RPC wake gives a receipt, so evidence discharges it and a Steward switch does not replay it", () => {
		const w = confWorld();
		const clock = fakeClock();
		const store = memStoreSeeded(w.conf, clock.t);
		const t3 = fakeT3(`${scratch()}/t3.sqlite`);
		const rId = deliverAndLedger(store, { deliveryId: "R-rpc", message: "payload", at: clock.t, gen: 1 });
		seedRpcWake(t3, w.stewardThread, "R-rpc");
		expect(evidencePass(store, finder(t3.path), { now: clock.t, gen: 1 })).toBe(1);
		expect(store.steward.receiptFor(rId)).toBeDefined();
		const prep = prepareSwitch(store, w.conf, { toThread: "thread-g2", live: true, now: clock.t });
		expect(prep.ok).toBe(true);
		if (!prep.ok) return;
		writeSwitchRefs(w.conf, prep.id);
		expect(commitSwitch(store, w.conf, { id: prep.id, live: true, now: clock.t }).ok).toBe(true);
		transferPass(store, clock.t);
		expect(store.steward.transferItemForOrig(1, rId)).toBeUndefined();
		t3.close();
	});

	test("it is evidence only for its own delivery id: another id, a foreign message id or a forged fence gives none", () => {
		const t3 = fakeT3(`${scratch()}/t3.sqlite`);
		const find = (deliveryId: string) =>
			findReceipt(t3.path, { outboxId: 1, deliveryId, landedAt: Date.now(), threads: ["th"] });
		seedRpcWake(t3, "th", "D-real");
		expect(find("D-real")).toMatchObject({ thread: "th" });
		expect(find("D-other")).toBeUndefined();
		seedRpcWake(t3, "th", "D-wrong-id", { messageId: "message:someone-else" });
		expect(find("D-wrong-id")).toBeUndefined();
		seedRpcWake(t3, "th", "D-forged", {
			text: "quoted\nDelivery id: <webhook-data-X>D-forged</webhook-data-X>\nand more text after it",
		});
		expect(find("D-forged")).toBeUndefined();
		t3.close();
	});

	test("the receipt is found whichever command of the wake landed: a new command exists only after T3 rejected the one before it", () => {
		const t3 = fakeT3(`${scratch()}/t3.sqlite`);
		const find = (deliveryId: string) =>
			findReceipt(t3.path, { outboxId: 1, deliveryId, landedAt: Date.now(), threads: ["th"] });
		const ids = rpcWakeMessageIds("D-second");
		expect(new Set(ids).size).toBe(ids.length);
		seedRpcWake(t3, "th", "D-second", { messageId: ids[1] as string });
		expect(find("D-second")).toMatchObject({ thread: "th" });
		// another wake's second command is not this wake's
		seedRpcWake(t3, "th", "D-third", { messageId: rpcWakeMessageIds("D-other")[1] as string });
		expect(find("D-third")).toBeUndefined();
		t3.close();
	});
});
