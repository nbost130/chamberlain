import { describe, expect, test } from "bun:test";
import { PREPARE_PR_DEFAULTS, parsePreparePr } from "./config.ts";

describe("parsePreparePr", () => {
	test("defaults when omitted", () => {
		expect(parsePreparePr(undefined)).toMatchObject({
			enabled: false,
			intervalMinutes: 1,
			oneWayMode: "shadow",
			otherMode: "shadow",
		});
		expect(parsePreparePr(undefined).repos).toEqual([...PREPARE_PR_DEFAULTS.repos]);
	});
	test("independent oneWayMode and otherMode", () => {
		const c = parsePreparePr({ enabled: true, oneWayMode: "live", otherMode: "shadow" });
		expect(c.oneWayMode).toBe("live");
		expect(c.otherMode).toBe("shadow");
	});
	test("refuses unknown keys and bad modes", () => {
		expect(() => parsePreparePr({ loud: true })).toThrow("unknown key");
		expect(() => parsePreparePr({ oneWayMode: "loud" })).toThrow("oneWayMode");
		expect(() => parsePreparePr({ intervalMinutes: 0 })).toThrow("intervalMinutes");
	});
	test("hosts default to none, and a host to shadow and its own no-mistakes home", () => {
		expect(parsePreparePr({}).hosts).toEqual([]);
		const repos = [{ name: "my-repo", path: "/srv/my-repo" }];
		expect(parsePreparePr({ hosts: [{ name: "builder-2", repos }] }).hosts).toEqual([
			{ name: "builder-2", repos, stateDb: "~/.no-mistakes/state.sqlite", mode: "shadow" },
		]);
	});
	test.each([
		["an unknown key", { ssh: "x" }, "unknown key"],
		["a bad mode", { mode: "loud" }, "hosts[0].mode"],
		["no repos", { repos: undefined }, "hosts[0].repos"],
		["a path this machine would expand", { repos: [{ name: "r", path: "~/r" }] }, "absolute path"],
		["a name that is not one", { name: "-oProxyCommand=x y" }, "hosts[0].name"],
		["a relative stateDb", { stateDb: "state.sqlite" }, "hosts[0].stateDb"],
	])("refuses a host with %s", (_name, over, message) => {
		const host = { name: "builder-2", repos: [{ name: "r", path: "/srv/r" }], ...over };
		expect(() => parsePreparePr({ hosts: [host] })).toThrow(message);
	});
	test("refuses two hosts of one name", () => {
		const host = { name: "builder-2", repos: [{ name: "r", path: "/srv/r" }] };
		expect(() => parsePreparePr({ hosts: [host, host] })).toThrow("two hosts");
	});
});
