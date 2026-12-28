import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { openStore } from "./core/store/sqlite-store.ts";
import { dbPath } from "./core/store/store.ts";
import { EXIT_GIVEN_UP, givenUpText, unconfirmedText } from "./note.ts";

describe("chamberlain note receipts (#222)", () => {
	/** note.ts as a real process on a scratch state directory. */
	function cli(dir: string, ...args: string[]) {
		const { XDG_STATE_HOME: _s, XDG_CACHE_HOME: _c, XDG_CONFIG_HOME: _f, CHAMBERLAIN_STATE: _a, ...rest } = process.env;
		return spawnSync(process.execPath, [new URL("./note.ts", import.meta.url).pathname, ...args], {
			env: { ...rest, HOME: dir, CHAMBERLAIN_STATE: `${dir}/state`, CHAMBERLAIN_CONF: `${dir}/conf` },
			encoding: "utf8",
		});
	}
	const ARGS = ["--from", "Report thread", "--thread", "t1", "Status: done."];

	test("a given-up exit code is not one note or startup already uses", () => {
		expect([0, 1, 2, 3, 4]).not.toContain(EXIT_GIVEN_UP);
	});

	test("a repeat exits 0 while the earlier copy is on its way, and 5 once it is cancelled or dead-lettered", () => {
		for (const giveUp of ["cancel", "dead_letter"] as const) {
			const dir = mkdtempSync(`${tmpdir()}/chamberlain-notecmd-`);
			// The first run makes the state directory; it refuses, because no daemon beats there yet.
			expect(cli(dir, ...ARGS).status).toBe(3);
			const beat = () => {
				const store = openStore(dbPath(`${dir}/state`));
				store.state.set("heartbeat", { t: new Date().toISOString() });
				return store;
			};
			beat().close();
			const first = cli(dir, ...ARGS);
			expect(first.status).toBe(0);
			const id = first.stdout.split(" ")[0]!;
			expect(first.stdout).toContain("held for the Steward");

			const again = cli(dir, ...ARGS);
			expect(again.status).toBe(0);
			expect(again.stdout).toStartWith(`${id} was sent before and is held for the Steward`);

			const store = beat();
			const row = store.wakes.compose(
				Date.now(),
				(held) => ({ deliveryId: id, message: held[0]!.message, folded: 0, members: held.map((h) => h.deliveryId) }),
				null,
			)!;
			if (giveUp === "cancel") store.wakes.cancel(id, Date.now());
			else store.wakes.finish(row.id, "dead_letter", Date.now());
			store.close();

			const lost = cli(dir, ...ARGS);
			expect(lost.status).toBe(EXIT_GIVEN_UP);
			expect(lost.stdout).toBe("");
			expect(lost.stderr).toContain(
				giveUp === "cancel" ? `${id} was sent before and cancelled` : `${id} was sent before and dead-lettered`,
			);
		}
	});

	test("a given-up receipt asks for a look at the Steward's thread, and a dead letter names the retry for the wake that carries it", () => {
		const dead = givenUpText("note:abc", "dead_letter", "note:abc", "chamberlain wakes");
		expect(dead).toContain("not confirmed delivered");
		expect(dead).toContain("Look at the Steward's thread first");
		expect(dead).toContain("`chamberlain wakes retry note:abc`");
		expect(dead).toContain("t3_thread_send");
		// Carried in a digest or claimed by a fresh wake, the retry names that wake: `wakes` finds it by its own id.
		const inDigest = givenUpText("note:abc", "dead_letter", "digest:1", "chamberlain wakes");
		expect(inDigest).toContain("(in wake digest:1)");
		expect(inDigest).toContain("`chamberlain wakes retry digest:1`");
		const cancelled = givenUpText("note:abc", "cancelled", "note:abc", "chamberlain wakes");
		expect(cancelled).toContain("cancelled: it was not confirmed delivered");
		expect(cancelled).toContain("Look at the Steward's thread first");
		expect(cancelled).not.toContain("retry");
		expect(cancelled).not.toContain("did not reach");
	});

	test("a note whose carrier ended without confirming it names that wake, and never offers a retry, which would not carry the note", () => {
		const text = unconfirmedText("note:abc", "delivered", "w1");
		expect(text).toContain("the wake w1 that was never confirmed (that wake is delivered)");
		expect(text).toContain("t3_thread_send");
		expect(text).not.toContain("retry");
	});
});
