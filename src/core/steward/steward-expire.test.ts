/** `steward expire` (#212): the operator's way to clear a retired generation's old wakes, with no hand edit of the database. */
import { describe, expect, test } from "bun:test";
import { testRelayLock } from "../../testing/lock.ts";
import { useStewardSwitchFixtures } from "../../testing/steward-switch-fixtures.ts";
import { createRelay } from "../delivery/relay.ts";
import type { Store } from "../store/store.ts";
import { runExpire } from "./steward-expire.ts";
import { composeTransferBatch, transferPass } from "./steward-transfer.ts";

const { switchWorld } = useStewardSwitchFixtures();
const HOUR = 3600_000;
const T0 = 1_700_000_000_000;

describe("steward expire", () => {
	const run = (s: Store, args: string, now: number) => {
		const lines: string[] = [];
		const code = runExpire(s, args.split(" ").filter(Boolean), (l) => lines.push(l), now);
		return { code, text: lines.join("\n") };
	};
	const retired = () => {
		const f = switchWorld(T0);
		const old = f.land("old", T0);
		const recent = f.land("recent", T0 + 9 * HOUR);
		const now = T0 + 10 * HOUR;
		f.switchTo("g2", now);
		transferPass(f.s, now);
		return { ...f, old, recent, now };
	};

	test("without --live it lists what it would expire and changes nothing", () => {
		const { s, old, now, heldIds } = retired();
		const r = run(s, "--gen 1 --older-than 5", now);
		expect(r.code).toBe(0);
		expect(r.text).toContain("would expire 1 unreceipted wakes of generation 1");
		expect(r.text).toContain("old age=10h");
		expect(r.text).toContain("nothing changed");
		expect(s.steward.ledger(old)!.expiredAt).toBeUndefined();
		expect(heldIds()).toHaveLength(2);
	});

	test("with --live the old wake is expired; the next pass drops only its held replay", () => {
		const { s, old, recent, now, heldIds } = retired();
		const r = run(s, "--gen 1 --older-than 5 --live", now);
		expect(r).toMatchObject({ code: 0, text: expect.stringContaining("expired 1 unreceipted wakes") });
		expect(s.steward.ledger(old)!.expiredAt).toBe(now);
		expect(transferPass(s, now + 1)).toMatchObject({ dropped: 1, closed: 0 });
		expect(heldIds()).toEqual([`transfer:${recent}:g1`]);
	});

	test("--older-than 0 gives up everything left, so the transfer closes; a second run finds nothing", () => {
		const { s, now } = retired();
		expect(run(s, "--gen 1 --older-than 0 --live", now).text).toContain("expired 2 ");
		expect(transferPass(s, now + 1)).toMatchObject({ dropped: 2, closed: 1 });
		expect(run(s, "--live --older-than 0 --gen 1", now + 2)).toMatchObject({
			code: 0,
			text: expect.stringContaining("expired 0 "),
		});
	});

	test("a composed replay not yet sent is cancelled; one already sent is left, and its transfer still closes", () => {
		const { s, now, replay } = retired();
		const sent = replay(2, now);
		run(s, "--gen 1 --older-than 0 --live", now + 1);
		expect(transferPass(s, now + 2)).toMatchObject({ closed: 1 });
		expect(s.wakes.byId(sent.id)!.status).toBe("delivered");

		const again = retired();
		const pending = again.s.wakes.compose(now, (held) => composeTransferBatch(held, now)!, null)!;
		run(again.s, "--gen 1 --older-than 0 --live", now + 1);
		expect(transferPass(again.s, now + 2)).toMatchObject({ dropped: 2, closed: 1 });
		expect(again.s.wakes.byId(pending.id)!.status).toBe("cancelled");
	});

	test("the relay sends no held replay that was expired since the last transfer pass, and still sends the rest", async () => {
		const { s, recent, now } = retired();
		const posts: string[] = [];
		const clock = { t: now + 1 };
		const relay = createRelay({
			store: s,
			lock: testRelayLock(s),
			now: () => clock.t,
			gate: () => "idle",
			log: () => {},
			alarm: () => {},
			wake: {
				ready: () => true,
				send: async (_id, message) => {
					posts.push(message);
					return { ok: true, status: 202 };
				},
			},
		});
		run(s, "--gen 1 --older-than 5 --live", now + 1);
		for (let i = 0; i < 4; i++) {
			await relay.pass();
			clock.t += HOUR / 60; // past the grace the relay gives the Steward after a post
		}
		const sent = posts.join("\n");
		expect(sent).toContain("payload of recent");
		expect(sent).not.toContain("payload of old");
		expect(s.wakes.find(`transfer:${recent}:g1`)?.status).toBe("delivered");
	});

	test("the current generation, and one that never was, are refused", () => {
		const { s, now, land } = retired();
		const mine = land("mine", T0, 2);
		for (const gen of [2, 9]) {
			const r = run(s, `--gen ${gen} --older-than 0 --live`, now);
			expect(r.code).toBe(2);
			expect(r.text).toContain(`generation ${gen} has no transfer`);
		}
		expect(s.steward.ledger(mine)!.expiredAt).toBeUndefined();
	});

	test("a long list is cut at twenty, with the rest counted", () => {
		const { s, switchTo, land } = switchWorld(T0);
		for (let i = 0; i < 23; i++) land(`w${i}`, T0);
		switchTo("g2", T0 + HOUR);
		expect(run(s, "--gen 1 --older-than 0", T0 + HOUR).text).toContain("and 3 more");
	});

	test.each([
		"",
		"--gen 1",
		"--older-than 5 --live",
		"--gen 1 --older-than",
		"--gen 1.5 --older-than 5",
		"--gen 1 --older-than -5",
		"--gen 1 --older-than soon",
		"--gen 1 --older-than 5 --dry-run",
		"1 --older-than 5",
	])("bad arguments run nothing: %p", (args) => {
		const { s, old, now } = retired();
		expect(run(s, args, now)).toMatchObject({ code: 2, text: expect.stringContaining("usage:") });
		expect(s.steward.ledger(old)!.expiredAt).toBeUndefined();
	});
});
