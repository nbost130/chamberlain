/** #157: a mistake in `sweep.preparePr.hosts` is told, and costs no check that works without it. And the engine's own wiring of the hosts. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFakeAdapter } from "../../testing/fake-adapter.ts";
import { useFleetReplenishFixtures } from "../../testing/fleet-replenish-fixtures.ts";
import { addRun, harness } from "../../testing/prepare-pr-hosts.ts";
import { readSweepConfig } from "../sweep/sweep.ts";
import { createEngine } from "./engine.ts";

const GOOD = { name: "alpha", mode: "live" };
const CONFIG_SOURCE = "check:prepare-pr-hosts";

describe("a mistake in hosts", () => {
	test.each([
		["a bad mode", { name: "beta", mode: "loud" }, "hosts[1].mode"],
		["an unknown key", { name: "beta", ssh: "x" }, "unknown key"],
		["no repos", { name: "beta", repos: [] }, "hosts[1].repos"],
		["a second entry of one name", { name: "alpha" }, "already"],
		["a name that no server has", { name: "nowhere" }, "sshHost"],
	])("%s is told at once and once, and every other check still runs", async (_name, bad, why) => {
		const h = harness([GOOD, bad]);
		h.localRuns.push("LOCAL1");
		addRun(h.db(), { id: "RUN1" });
		expect(await h.ticks()).toBe(2);
		const told = h.wakes.filter((w) => w.includes("could not check"));
		expect(told).toHaveLength(1);
		expect(told[0]).toContain(bad.name);
		expect(told[0]).toContain(why);
		expect(h.wakes.join()).toContain("LOCAL1");
		await h.ticks(20);
		expect(h.wakes.filter((w) => w.includes("could not check"))).toHaveLength(1);
		expect(h.wakes.join()).toContain("RUN1");
	});

	test.each([["relay-host"], [{ alpha: {} }], [false]])(
		"hosts that is not a list (%p) is told, and this host is checked",
		async (value) => {
			const h = harness([], value);
			h.localRuns.push("LOCAL1");
			expect(await h.ticks()).toBe(2);
			expect(h.wakes.join()).toContain("LOCAL1");
			expect(h.wakes.join()).toContain("hosts must be an array");
		},
	);

	test("is told though every host is in shadow, keeps that host's items, and clears when it is mended", async () => {
		const h = harness([{ name: "alpha" }]);
		addRun(h.db(), { id: "RUN1" });
		await h.ticks(16);
		const write = (mode: string) => {
			const hosts = [{ name: "alpha", mode, repos: [{ name: "my-repo", path: "/srv/my-repo" }] }];
			const preparePr = { enabled: true, repos: [{ name: "my-repo", path: "/tmp/example" }], hosts };
			writeFileSync(join(h.conf, "config.json"), JSON.stringify({ schemaVersion: 1, sweep: { preparePr } }));
		};
		write("loud");
		expect(await h.ticks(3)).toBe(1);
		expect(h.item("prepare-pr:RUN1:review:awaiting_approval:abc12345")?.status).toBe("triggered");
		write("shadow");
		expect(await h.ticks()).toBe(0);
		expect(h.store.items.list({ source: CONFIG_SOURCE }).map((i) => i.status)).toEqual(["resolved"]);
		write("loud");
		expect(await h.ticks()).toBe(1);
	});

	test("leaves the rest of the sweep section as it is without it", () => {
		const sweep = { checks: [{ name: "disk", command: ["df"] }], idleParents: { thresholdMinutes: 12 } };
		const read = (hosts: unknown) => {
			const { conf } = harness();
			const preparePr = { enabled: true, oneWayMode: "live", hosts };
			writeFileSync(join(conf, "config.json"), JSON.stringify({ schemaVersion: 1, sweep: { ...sweep, preparePr } }));
			const { preparePr: p, ...rest } = readSweepConfig(conf);
			return { ...rest, enabled: p.enabled, oneWayMode: p.oneWayMode };
		};
		expect(read([{ name: "beta", mode: "loud" }])).toEqual(read([]));
	});
});

describe("the engine", () => {
	const fixtures = useFleetReplenishFixtures(createEngine);

	test("reads each host at its server's sshHost", async () => {
		const targets: string[] = [];
		const repos = [{ name: "my-repo", path: "/srv/my-repo" }];
		const preparePr = {
			enabled: true,
			repos: [{ name: "my-repo", path: "/no/such" }],
			hosts: [{ name: "alpha", repos }],
		};
		const h = fixtures.harness({
			now: Date.now(),
			configDoc: { schemaVersion: 1, sweep: { preparePr } },
			servers: [
				{ name: "main", adapter: createFakeAdapter() },
				{ name: "alpha", adapter: createFakeAdapter(), sshHost: "ada@alpha.example" },
			],
			preparePrNm: {
				listRunning: () => [],
				parkedSinceOf: () => new Map(),
				ssh: async (_cmd, args) => {
					targets.push(args.at(-2)!);
					return '{"repo":0,"known":1}\n';
				},
			},
		});
		await h.engine.tick();
		expect(targets).toEqual(["ada@alpha.example"]);
	});
});
