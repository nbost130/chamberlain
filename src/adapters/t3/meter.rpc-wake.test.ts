/** A wake sent over RPC (fresh-wake.ts) is a plain user message; the turn meter must still know its kind and delivery id (#151). */
import { expect, test } from "bun:test";
import { t3Meter } from "./meter.ts";
import { base, before, deliver, fixture, turn } from "./meter-fixture.test.ts";
import { rpcWakeMessageIds } from "./receipts.ts";

/** Makes the fixture's webhook wake the RPC kind: no scheduled-task id, and the message id under which `message` is stored. */
function asRpcWake(db: import("bun:sqlite").Database, messageId: string) {
	const old = "scheduled-task-message:fixture:webhook:delivery:fixture";
	db.run(`UPDATE ${base}messages SET message_id = ?, payload_json = json_remove(payload_json, '$.scheduledTaskId')`, [
		messageId,
	]);
	db.run(
		`UPDATE ${base}runs SET payload_json = json_set(payload_json, '$.userMessageId', ?) WHERE json_extract(payload_json, '$.userMessageId') = ?`,
		[messageId, old],
	);
}

test("a turn that ran a fresh RPC wake carries its delivery id and kind, so its usage is that wake's", () =>
	fixture((db, path) => {
		turn(db, "claudeAgent");
		asRpcWake(db, rpcWakeMessageIds(deliver)[0] as string);
		const { rows } = t3Meter(path, "fixture-thread", before) as { rows: { kind: string; deliveryId?: string }[] };
		expect(rows[0]).toMatchObject({ kind: "sweep", deliveryId: deliver });
	}));

test("a message whose id is not the one its fenced delivery id fixes is a plain message with no delivery id", () =>
	fixture((db, path) => {
		turn(db, "claudeAgent");
		asRpcWake(db, "message:someone-else");
		const { rows } = t3Meter(path, "fixture-thread", before) as { rows: { kind: string; deliveryId?: string }[] };
		expect(rows[0]?.deliveryId).toBeUndefined();
		expect(rows[0]?.kind).not.toBe("sweep");
	}));
