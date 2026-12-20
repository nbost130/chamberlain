import { describe, expect, test } from "bun:test";
import { DEFAULT_FLEET_REPLENISH, parseFleetReplenish } from "./fleet-replenish-config.ts";
import { ConfigFileError, parseConfigDoc } from "./layout-schema.ts";

describe("parseFleetReplenish", () => {
	test("absent or null returns disabled defaults", () => {
		expect(parseFleetReplenish(undefined)).toEqual(DEFAULT_FLEET_REPLENISH);
		expect(parseFleetReplenish(null)).toEqual(DEFAULT_FLEET_REPLENISH);
		expect(DEFAULT_FLEET_REPLENISH.enabled).toBe(false);
		expect(DEFAULT_FLEET_REPLENISH.whenAway).toBe(true);
	});

	test("parses a complete valid configuration", () => {
		const parsed = parseFleetReplenish({
			enabled: true,
			minActive: 4,
			targetActive: 6,
			cooldownMinutes: 45,
			whenAway: true,
			overnightWindow: { start: "22:00", end: "07:00", timezone: "UTC" },
			excludeServers: ["laptop", "laptop", " sandbox "],
			excludeProjects: ["proj-internal", " Docs "],
		});
		expect(parsed).toEqual({
			enabled: true,
			minActive: 4,
			targetActive: 6,
			cooldownMinutes: 45,
			whenAway: true,
			overnightWindow: { start: "22:00", end: "07:00", timezone: "UTC" },
			excludeServers: ["laptop", "sandbox"],
			excludeProjects: ["proj-internal", "Docs"],
		});
	});

	test("accepts an overnightWindow without timezone (uses host zone at evaluation)", () => {
		const parsed = parseFleetReplenish({
			enabled: true,
			overnightWindow: { start: "23:30", end: "06:15" },
		});
		expect(parsed.overnightWindow).toEqual({ start: "23:30", end: "06:15" });
	});

	test("rejects unknown keys and wrong top-level shapes", () => {
		expect(() => parseFleetReplenish([])).toThrow("expected an object");
		expect(() => parseFleetReplenish("yes")).toThrow("expected an object");
		expect(() => parseFleetReplenish({ enabled: true, bogus: 1 })).toThrow('unknown key "bogus"');
	});

	test("validates numeric and boolean fields strictly", () => {
		expect(() => parseFleetReplenish({ enabled: "true" })).toThrow("enabled must be true or false");
		expect(() => parseFleetReplenish({ whenAway: 1 })).toThrow("whenAway must be true or false");
		expect(() => parseFleetReplenish({ minActive: 0 })).toThrow("minActive must be a positive whole number");
		expect(() => parseFleetReplenish({ minActive: 2.5 })).toThrow("minActive must be a positive whole number");
		expect(() => parseFleetReplenish({ minActive: 4, targetActive: 3 })).toThrow(
			"targetActive must be a whole number >= minActive (4)",
		);
		expect(() => parseFleetReplenish({ cooldownMinutes: 0 })).toThrow(
			"cooldownMinutes must be a positive whole number",
		);
		expect(() => parseFleetReplenish({ cooldownMinutes: -5 })).toThrow(
			"cooldownMinutes must be a positive whole number",
		);
		expect(() => parseFleetReplenish({ enabled: true, whenAway: false })).toThrow(
			"enabled requires whenAway: true or overnightWindow",
		);
	});

	test("validates overnightWindow start, end, and IANA timezone", () => {
		expect(() => parseFleetReplenish({ overnightWindow: "22:00-07:00" })).toThrow("expected an object");
		expect(() => parseFleetReplenish({ overnightWindow: { start: "24:00", end: "07:00" } })).toThrow(
			'start must be a 24-hour "HH:MM" string',
		);
		expect(() => parseFleetReplenish({ overnightWindow: { start: "22:00", end: "7:00" } })).toThrow(
			'end must be a 24-hour "HH:MM" string',
		);
		expect(() => parseFleetReplenish({ overnightWindow: { start: "22:00", end: "22:00" } })).toThrow(
			"start and end must differ",
		);
		expect(() =>
			parseFleetReplenish({ overnightWindow: { start: "22:00", end: "07:00", timezone: "Mars/Olympus" } }),
		).toThrow("timezone must be a valid IANA time zone");
		expect(() => parseFleetReplenish({ overnightWindow: { start: "22:00", end: "07:00", extra: true } })).toThrow(
			'unknown key "extra"',
		);
	});

	test("validates exclusion lists", () => {
		expect(() => parseFleetReplenish({ excludeServers: "main" })).toThrow(
			"excludeServers must be a list of non-empty strings",
		);
		expect(() => parseFleetReplenish({ excludeServers: [""] })).toThrow(
			"excludeServers must be a list of non-empty strings",
		);
		expect(() => parseFleetReplenish({ excludeProjects: [123] })).toThrow(
			"excludeProjects must be a list of non-empty strings",
		);
	});

	test("integrates with parseConfigDoc as a validated config.json section", () => {
		const valid = {
			schemaVersion: 1,
			fleetReplenish: {
				enabled: true,
				minActive: 3,
				cooldownMinutes: 30,
				overnightWindow: { start: "22:00", end: "07:00", timezone: "UTC" },
			},
		};
		expect(parseConfigDoc(valid)).toBe(valid);
		expect(() =>
			parseConfigDoc({
				schemaVersion: 1,
				fleetReplenish: { enabled: true, minActive: 0 },
			}),
		).toThrow(ConfigFileError);
	});
});
