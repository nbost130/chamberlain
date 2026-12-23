/** #212 end to end: real processes on one database. The daemon reads the configured cutoff, and `steward expire` clears what is left. */
import { expect, test } from "bun:test";
import { publishSwitchRef, seedGen1 } from "./core/steward/steward-gens.ts";
import { prepareSwitch } from "./core/steward/steward-prepare.ts";
import { accepted, daemon, registerCrashHooks, rows, SRC, TIMEOUT, world } from "./testing/crash-fixtures.ts";

registerCrashHooks();

const HOUR = 3600_000;

test(
	"a switch replays the recent wake and not the old one; steward expire then closes the transfer",
	async () => {
		const w = await world("Q-age");
		const cli = async (...args: string[]) => {
			const p = w.spawn([`${SRC}cli.ts`, "steward", ...args]);
			await p.exited;
			return p.exitCode;
		};
		seedGen1(w.store, w.conf);
		for (const [deliveryId, hours] of [
			["old", 5],
			["recent", 1],
		] as const) {
			const at = Date.now() - hours * HOUR;
			w.store.wakes.enqueue({ deliveryId, message: `news ${deliveryId}`, queuedAt: at });
			const row = w.store.wakes.find(deliveryId)!;
			w.store.wakes.finish(row.id, "delivered", at);
			w.store.steward.insertLedger({ outboxId: row.id, gen: 1, origin: "live" });
		}
		const prep = prepareSwitch(w.store, w.conf, { toThread: "thread-g2", live: true });
		if (!prep.ok) throw new Error(prep.error);
		const url = `http://127.0.0.1:${new URL((await Bun.file(`${w.conf}/wake-url`).text()).trim()).port}/wake`;
		w.bindWake(url, "thread-g2");
		publishSwitchRef(w.conf, prep.id, "wake", `${url}\n`);
		publishSwitchRef(w.conf, prep.id, "compact", `${url}\n`);
		expect(await cli("switch", prep.id, "--live")).toBe(0);

		const cutoff = { CHAMBERLAIN_STEWARD_TRANSFER_MAX_AGE_MS: String(2 * HOUR) };
		await daemon(w, () => accepted.some((a) => a.message.includes("news recent")), cutoff);
		expect(accepted.some((a) => a.message.includes("news old"))).toBe(false);
		const closed = () => rows(w, "SELECT closed_at FROM steward_transfers WHERE from_gen = 1")[0]!.closed_at !== null;
		expect(closed()).toBe(false);

		expect(await cli("expire", "--gen", "2", "--older-than", "0", "--live")).toBe(2);
		expect(await cli("expire", "--gen", "1", "--older-than", "0")).toBe(0);
		expect(rows(w, "SELECT 1 FROM steward_deliveries WHERE expired_at IS NOT NULL")).toHaveLength(1);
		expect(await cli("expire", "--gen", "1", "--older-than", "0", "--live")).toBe(0);
		await daemon(w, closed, cutoff);
		expect(closed()).toBe(true);
	},
	TIMEOUT * 2,
);
