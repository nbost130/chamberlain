/** #212: a switch away from a long-lived Steward replays only recent unreceipted wakes; older ones expire, and the transfer still closes. */
import { describe, expect, test } from "bun:test";
import { useStewardSwitchFixtures } from "../../testing/steward-switch-fixtures.ts";
import { DELIVERED_KEEP_MS } from "../delivery/deliver.ts";
import type { Store } from "../store/store.ts";
import { isDischarged } from "./steward-discharge.ts";
import { evidencePass } from "./steward-evidence.ts";
import { recoverSteward } from "./steward-recover.ts";
import { stewardStatus } from "./steward-status.ts";
import { transferPass } from "./steward-transfer.ts";
import { DEFAULT_TRANSFER_MAX_AGE_MS } from "./steward-transfer-set.ts";

const { switchWorld } = useStewardSwitchFixtures();
const HOUR = 3600_000;
const T0 = 1_700_000_000_000;

const receipt = (s: Store, outboxId: number, at: number) =>
	s.steward.insertReceipt({ outboxId, kind: "t3-run", runId: `run-${outboxId}`, thread: "g1", recordedAt: at });

describe("the transfer age cutoff", () => {
	test("a wake that landed exactly the cutoff before the switch is replayed; one a millisecond older expires", () => {
		const { s, switchTo, land, heldIds } = switchWorld(T0);
		const at = T0 + 400 * HOUR;
		const older = land("older", at - DEFAULT_TRANSFER_MAX_AGE_MS - 1);
		const edge = land("edge", at - DEFAULT_TRANSFER_MAX_AGE_MS);
		switchTo("g2", at);
		expect(transferPass(s, at)).toMatchObject({ expired: 1, held: 1, closed: 0 });
		expect(heldIds()).toEqual([`transfer:${edge}:g1`]);
		expect(s.steward.ledger(older)).toMatchObject({ origin: "live", expiredAt: at });
		expect(s.steward.ledger(edge)!.expiredAt).toBeUndefined();
	});

	test("when everything unreceipted is too old, nothing is replayed and the transfer seals and closes in the same pass", () => {
		const { s, switchTo, land, heldIds } = switchWorld(T0);
		const ids = Array.from({ length: 12 }, (_, i) => land(`old-${i}`, T0 + i * HOUR));
		const at = T0 + 400 * HOUR;
		switchTo("g2", at);
		expect(transferPass(s, at)).toMatchObject({ expired: 12, held: 0, closed: 1 });
		expect(heldIds()).toEqual([]);
		expect(s.steward.itemsOfTransfer(1)).toEqual([]);
		expect(s.steward.transfer(1)).toMatchObject({ sealedAt: at, closedAt: at });
		expect(ids.every((id) => isDischarged(s, id))).toBe(true);
		expect(transferPass(s, at + HOUR)).toEqual({ held: 0, sealed: 0, closed: 0, dropped: 0, expired: 0 });
	});

	test("an attempt still pending on the retired generation keeps the transfer open, however old the rest is", () => {
		const { s, switchTo, land } = switchWorld(T0);
		land("old", T0);
		s.wakes.enqueue({ deliveryId: "in-flight", message: "m", queuedAt: T0 });
		const row = s.wakes.find("in-flight")!;
		s.wakes.beginAttempt(row.id, T0, 1);
		const at = T0 + 400 * HOUR;
		switchTo("g2", at);
		expect(transferPass(s, at)).toMatchObject({ expired: 1, sealed: 0, closed: 0 });
		// It lands on the retired Steward after the switch: that is new, whenever it was queued, so it is replayed.
		s.wakes.finish(row.id, "delivered", at + 1);
		s.steward.insertLedger({ outboxId: row.id, gen: 1, origin: "live" });
		expect(transferPass(s, at + 1)).toMatchObject({ expired: 0, held: 1, sealed: 1, closed: 0 });
	});

	test("mixed: the recent wake is replayed, and its receipt closes the transfer", () => {
		const { s, switchTo, land, replay } = switchWorld(T0);
		const at = T0 + 400 * HOUR;
		land("old", T0);
		const recent = land("recent", at - HOUR);
		switchTo("g2", at);
		expect(transferPass(s, at)).toMatchObject({ expired: 1, held: 1, closed: 0 });
		const env = replay(2, at + 1);
		expect(env.members.map((m) => m.deliveryId)).toEqual([`transfer:${recent}:g1`]);
		receipt(s, env.id, at + 2);
		expect(transferPass(s, at + 3)).toMatchObject({ held: 0, closed: 1 });
	});

	test("the cutoff counts from the switch, so a recent wake is still replayed by a daemon that was down for a week", () => {
		const { s, switchTo, land } = switchWorld(T0);
		land("recent", T0);
		switchTo("g2", T0 + HOUR);
		expect(transferPass(s, T0 + 168 * HOUR)).toMatchObject({ expired: 0, held: 1 });
	});

	test("the configured age is used by the pass and by recovery", () => {
		const { s, conf, switchTo, land, heldIds } = switchWorld(T0);
		land("three-hours", T0);
		land("one-hour", T0 + 2 * HOUR);
		switchTo("g2", T0 + 3 * HOUR);
		const events: [string, unknown][] = [];
		const log = ((event: string, f: unknown) => events.push([event, f])) as never;
		recoverSteward({
			store: s,
			conf,
			log,
			findReceipt: () => undefined,
			now: T0 + 3 * HOUR,
			transferMaxAgeMs: 2 * HOUR,
		});
		expect(events).toContainEqual(["steward-transfer-expired", { expired: 1 }]);
		expect(heldIds()).toHaveLength(1);
		expect(transferPass(s, T0 + 3 * HOUR, HOUR / 2)).toMatchObject({ expired: 1, dropped: 1, closed: 1 });
	});

	test("an old replay held before the cutoff existed is given up for good, tombstoned and never held again", () => {
		const { s, switchTo, land, heldIds } = switchWorld(T0);
		const id = land("old", T0);
		const at = T0 + 400 * HOUR;
		switchTo("g2", at);
		expect(transferPass(s, at, Number.POSITIVE_INFINITY).held).toBe(1);
		expect(transferPass(s, at + 1)).toMatchObject({ expired: 1, dropped: 1, held: 0, closed: 1 });
		expect(heldIds()).toEqual([]);
		expect(s.wakes.known(`transfer:${id}:g1`)).toBe(true);
		expect(s.wakes.isDelivered(`transfer:${id}:g1`)).toBe(false);
	});

	test("a replay is as old as the wakes in it: repeated switches cannot keep an old wake alive, and every transfer closes", () => {
		const { s, switchTo, land, replay, heldIds } = switchWorld(T0);
		const roots = [land("a", T0), land("b", T0)];
		let gen = 1;
		// A switch every 12 hours, each successor retired before a receipt is found: the fifth is past 48 hours.
		for (; gen <= 4; gen++) {
			const at = T0 + gen * 12 * HOUR;
			switchTo(`g${gen + 1}`, at);
			expect(transferPass(s, at).expired).toBe(0);
			expect(heldIds()).toHaveLength(gen === 1 ? 2 : 1);
			replay(gen + 1, at);
		}
		switchTo("g6", T0 + 60 * HOUR);
		expect(transferPass(s, T0 + 60 * HOUR).held).toBe(0);
		expect(heldIds()).toEqual([]);
		expect(roots.every((id) => isDischarged(s, id))).toBe(true);
		transferPass(s, T0 + 60 * HOUR);
		expect(s.steward.openTransfers()).toEqual([]);
	});

	test("a replay that carries one recent wake is replayed whole", () => {
		const { s, switchTo, land, replay } = switchWorld(T0);
		land("a", T0);
		land("b", T0 + 40 * HOUR);
		switchTo("g2", T0 + 41 * HOUR);
		transferPass(s, T0 + 41 * HOUR);
		expect(replay(2, T0 + 41 * HOUR).members).toHaveLength(2);
		switchTo("g3", T0 + 60 * HOUR);
		expect(transferPass(s, T0 + 60 * HOUR).expired).toBe(0);
		expect(s.wakes.held(null).at(-1)!.message).toMatch(/payload of a[\s\S]*payload of b/);
	});

	test("the current Steward's own old wakes never expire", () => {
		const { s, switchTo, land } = switchWorld(T0);
		switchTo("g2", T0);
		const mine = land("mine", T0, 2);
		transferPass(s, T0 + 4000 * HOUR);
		expect(s.steward.ledger(mine)!.expiredAt).toBeUndefined();
		expect(isDischarged(s, mine)).toBe(false);
	});

	test("an expired wake is settled everywhere: no status line, no evidence scan, and retention prunes it", () => {
		const { s, switchTo, land } = switchWorld(T0);
		const id = land("old", T0);
		const at = T0 + 400 * HOUR;
		switchTo("g2", at);
		expect(s.wakes.prune(at)).toBe(0);
		transferPass(s, at);
		expect(stewardStatus(s).join("\n")).toContain("undischarged Steward deliveries: 0");
		expect(stewardStatus(s, "old").join("\n")).toContain("too old to replay");
		receipt(s, id, at + 1); // the retired Steward finished it after the switch: that does not hide the expiry
		expect(stewardStatus(s, "old").join("\n")).toMatch(/receipt kind=t3-run[\s\S]*too old to replay/);
		const asked: number[] = [];
		evidencePass(s, (c) => {
			asked.push(c.outboxId);
			return undefined;
		});
		expect(asked).toEqual([]);
		expect(s.wakes.prune(T0 + DELIVERED_KEEP_MS)).toBe(1);
		expect(s.wakes.byId(id)).toBeUndefined();
		expect(isDischarged(s, id)).toBe(true);
	});

	test("a root whose replay expired in a later generation is pruned with it", () => {
		const { s, switchTo, land, replay } = switchWorld(T0);
		land("root", T0);
		switchTo("g2", T0 + HOUR);
		transferPass(s, T0 + HOUR);
		replay(2, T0 + HOUR);
		switchTo("g3", T0 + 100 * HOUR);
		transferPass(s, T0 + 100 * HOUR);
		s.wakes.prune(T0 + 2000 * HOUR);
		expect(s.wakes.rows("delivered", null)).toEqual([]);
	});
});
