/**
 * `fleetReplenish` in config.json: opt-in overnight / AFK-gated low-watermark fleet replenishment wake.
 * Off by default. Pure and total: a missing or null section returns the disabled defaults, and anything malformed throws.
 */

import { bool, num, type Obj, object } from "./config-fields.ts";

export type OvernightWindow = {
	/** 24-hour wall-clock start ("HH:MM"), inclusive. */
	start: string;
	/** 24-hour wall-clock end ("HH:MM"), exclusive. May be earlier than `start` to cross midnight. */
	end: string;
	/** Optional IANA time zone (defaults to the host's local time zone when omitted). */
	timezone?: string;
};

export type FleetReplenishConfig = {
	enabled: boolean;
	minActive: number;
	targetActive?: number;
	cooldownMinutes: number;
	whenAway: boolean;
	overnightWindow?: OvernightWindow;
	excludeServers: readonly string[];
	excludeProjects: readonly string[];
};

const W = 'config.json: "fleetReplenish"';
const KEYS = [
	"enabled",
	"minActive",
	"targetActive",
	"cooldownMinutes",
	"whenAway",
	"overnightWindow",
	"excludeServers",
	"excludeProjects",
] as const;
const WINDOW_KEYS = ["start", "end", "timezone"] as const;
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const DEFAULT_FLEET_REPLENISH: FleetReplenishConfig = {
	enabled: false,
	minActive: 4,
	cooldownMinutes: 45,
	whenAway: true,
	excludeServers: [],
	excludeProjects: [],
};

/** Pure: parses a 24-hour "HH:MM" clock string into minutes since midnight (0..1439). */
export function parseClockMinutes(hhmm: string): number {
	const m = HHMM.exec(hhmm);
	if (!m) throw Error(`invalid 24-hour clock time "${hhmm}"`);
	return Number(m[1]) * 60 + Number(m[2]);
}

function parseClockField(o: Obj, key: "start" | "end", where: string): string {
	const v = o[key];
	if (typeof v !== "string" || !HHMM.test(v))
		throw Error(`${where}: ${key} must be a 24-hour "HH:MM" string (00:00-23:59)`);
	return v;
}

function parseTimezone(raw: unknown, where: string): string | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "string" || !raw.trim()) throw Error(`${where}: timezone must be a valid IANA time zone`);
	const zone = raw.trim();
	try {
		return new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone;
	} catch {
		throw Error(`${where}: timezone must be a valid IANA time zone`);
	}
}

function parseOvernightWindow(raw: unknown): OvernightWindow | undefined {
	if (raw === undefined || raw === null) return undefined;
	const where = `${W}.overnightWindow`;
	const o = object(raw, where, WINDOW_KEYS);
	const start = parseClockField(o, "start", where);
	const end = parseClockField(o, "end", where);
	if (start === end) throw Error(`${where}: start and end must differ`);
	const timezone = parseTimezone(o.timezone, where);
	return { start, end, ...(timezone ? { timezone } : {}) };
}

function parseStringList(raw: unknown, key: string): string[] {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string" || !x.trim()))
		throw Error(`${W}: ${key} must be a list of non-empty strings`);
	return [...new Set(raw.map((x) => (x as string).trim()))];
}

function parseTargetActive(raw: unknown, minActive: number): number | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < minActive)
		throw Error(`${W}: targetActive must be a whole number >= minActive (${minActive})`);
	return raw;
}

/** Pure: parses the `fleetReplenish` config section; null or absent returns disabled defaults. */
export function parseFleetReplenish(raw: unknown): FleetReplenishConfig {
	if (raw === undefined || raw === null) return DEFAULT_FLEET_REPLENISH;
	const o = object(raw, W, KEYS);
	const enabled = bool(o, "enabled", W, DEFAULT_FLEET_REPLENISH.enabled);
	const whenAway = bool(o, "whenAway", W, DEFAULT_FLEET_REPLENISH.whenAway);
	const minActive = num(o, "minActive", W, { d: DEFAULT_FLEET_REPLENISH.minActive, whole: true });
	const targetActive = parseTargetActive(o.targetActive, minActive);
	const overnightWindow = parseOvernightWindow(o.overnightWindow);
	if (enabled && !whenAway && !overnightWindow) throw Error(`${W}: enabled requires whenAway: true or overnightWindow`);
	return {
		enabled,
		minActive,
		...(targetActive !== undefined ? { targetActive } : {}),
		cooldownMinutes: num(o, "cooldownMinutes", W, { d: DEFAULT_FLEET_REPLENISH.cooldownMinutes, whole: true }),
		whenAway,
		...(overnightWindow ? { overnightWindow } : {}),
		excludeServers: parseStringList(o.excludeServers, "excludeServers"),
		excludeProjects: parseStringList(o.excludeProjects, "excludeProjects"),
	};
}
