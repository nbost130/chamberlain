import { expect, test } from "bun:test";
import { freshRig } from "../../testing/fresh-relay-rig.ts";

test("smoke: a wake goes over RPC, once, and is delivered with its ledger gone", async () => {
	const r = freshRig();
	r.enqueue("w1");
	await r.pass();
	expect(r.row("w1")).toMatchObject({ status: "delivered", attempts: 1 });
	expect(r.truth.rpc.map((m) => m.id)).toEqual(["w1"]);
	expect(r.store.state.keys("wake-ledger:")).toEqual([]);
	r.close();
});
