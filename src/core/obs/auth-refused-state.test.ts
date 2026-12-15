/** `auth-refused` is one server.state outage, ended by `connected`, and it is not the `down` state a session-error enters. */
import { expect, test } from "bun:test";
import { dataOf, eventRows } from "../../testing/obs.ts";
import { memStore } from "../../testing/store.ts";
import { logFor, obsFor } from "../log.ts";

test("a ticket refusal is its own state, and a later connect ends it", () => {
	const store = memStore();
	const obs = obsFor(store);
	obs.allow("server", ["laptop"]);
	const log = logFor(store);
	log("auth-refused", { server: "laptop", error: "HTTP 401" });
	log("auth-refused", { server: "laptop", error: "HTTP 401" });
	expect(dataOf(obs, "server.state")).toEqual([
		{ name: "laptop", state: "auth-refused", suppressed: 0, err: "http-4xx" },
	]);
	expect(store.events.query().filter((e) => e.event === "auth-refused")).toHaveLength(1);
	log("connected", { server: "laptop" });
	expect(dataOf(obs, "server.state")).toEqual([
		{ name: "laptop", state: "auth-refused", suppressed: 0, err: "http-4xx" },
		{ name: "laptop", state: "up", suppressed: 1 },
	]);
	expect(eventRows(obs).map((r) => r.event)).toEqual(["server.state", "server.state", "connected"]);
	store.close();
});
