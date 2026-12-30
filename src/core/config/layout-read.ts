/** Reading config.json. */
import { lstatSync, readFileSync } from "node:fs";
import { authorityProblem } from "../private.ts";
import { CONFIG_FILE, ConfigFileError, DEFAULT_CONF, parseConfigDoc } from "./layout-schema.ts";

/** The config.json text, after the operator-only write check. undefined when the file is absent. */
function readConfigText(conf: string): string | undefined {
	const p = `${conf}/${CONFIG_FILE}`;
	try {
		const bad = authorityProblem(lstatSync(p), "file");
		if (bad) throw new ConfigFileError(`${p}: ${bad}. It names commands the daemon runs: chmod 600 it first.`);
		return readFileSync(p, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw e;
	}
}

function parseJson(conf: string, text: string): unknown {
	try {
		return JSON.parse(text);
	} catch (e) {
		if (e instanceof SyntaxError) throw new ConfigFileError(`${conf}/${CONFIG_FILE} is not valid JSON: ${e.message}`);
		throw e;
	}
}

/** Parsed config.json with no schema check, so a diagnostic can still read one bad models role. */
export function readConfigJson(conf = DEFAULT_CONF): unknown {
	const text = readConfigText(conf);
	return text === undefined ? undefined : parseJson(conf, text);
}

/** The parsed config.json, or undefined when there is none. The file must be the operator's alone to write (not group- or world-writable). */
export function readConfigFile(conf = DEFAULT_CONF): Record<string, unknown> | undefined {
	const raw = readConfigJson(conf);
	return raw === undefined ? undefined : parseConfigDoc(raw);
}
