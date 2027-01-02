/** The hook lines in Claude Code's settings.json: what they are, and how they are merged into a file that has other things in it. */
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	constants,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

type Command = { type?: string; command?: string; timeout?: number };
type Group = { matcher?: string; hooks?: Command[] };
type Settings = Record<string, unknown> & { hooks?: Record<string, Group[]> };

/** The events the watcher reads, with the matcher each one needs. */
const EVENTS: Record<string, string | undefined> = {
	Notification: "permission_prompt|idle_prompt",
	Stop: undefined,
	StopFailure: undefined,
	SessionEnd: undefined,
};
/** A hook line of ours from an earlier install, whose path may differ: the binary, or a checkout's file. */
const OURS = /(?:(?:^|[/ '])chamberlain'? hook|\/adapters\/claude-code\/hook-cli\.ts'?)$/;

const group = (command: string, matcher: string | undefined): Group => ({
	...(matcher ? { matcher } : {}),
	hooks: [{ type: "command", command, timeout: 10 }],
});

export const settingsBlock = (command: string) => ({
	hooks: Object.fromEntries(Object.entries(EVENTS).map(([event, m]) => [event, [group(command, m)]])),
});

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** An event's groups without our lines; a group left with none goes. Everything else stays as it was. */
function others(groups: unknown, event: string): Group[] {
	if (groups === undefined) return [];
	if (!Array.isArray(groups)) throw Error(`hooks.${event} is not a list; nothing was changed`);
	return (groups as Group[]).flatMap((g) => {
		if (!Array.isArray(g?.hooks)) return [g];
		const kept = g.hooks.filter((h) => !OURS.test(h?.command ?? ""));
		if (kept.length === g.hooks.length) return [g];
		return kept.length ? [{ ...g, hooks: kept }] : [];
	});
}

/** Pure: `settings` with exactly one of our lines for each event. */
export function mergeHooks(settings: unknown, command: string): Settings {
	if (!isObject(settings) || (settings.hooks !== undefined && !isObject(settings.hooks)))
		throw Error("settings.json is not the shape expected; nothing was changed");
	const hooks: Record<string, Group[]> = { ...(settings.hooks as Record<string, Group[]> | undefined) };
	for (const [event, matcher] of Object.entries(EVENTS))
		hooks[event] = [...others(hooks[event], event), group(command, matcher)];
	return { ...settings, hooks };
}

function parsed(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		throw Error(`${path} is not valid JSON; nothing was changed`);
	}
}

/**
 * Puts `text` at `file` with exactly `mode`, whole or not at all. The file is written beside it first, under a name no one can have
 * planted: settings.json can hold secrets, and an existing file or link there would keep its own mode or take the text elsewhere.
 */
function replaceFile(file: string, text: string, mode: number): void {
	const temp = `${file}.chamberlain-new-${process.pid}-${randomUUID()}`;
	try {
		writeFileSync(temp, text, { mode, flag: "wx" });
		chmodSync(temp, mode); // the umask may have taken bits off
		renameSync(temp, file);
	} finally {
		rmSync(temp, { force: true });
	}
}

/** A copy that never writes over, or through, something already at `to`, with the mode of the original. */
function copyNew(from: string, to: string, mode: number): void {
	copyFileSync(from, to, constants.COPYFILE_EXCL);
	chmodSync(to, mode);
}

/** Merges the lines into the file, writing through a symlink, after copying the file that was there. */
export function installHooks(path: string, command: string, now: number): { changed: boolean; backup?: string } {
	const exists = existsSync(path);
	const file = exists ? realpathSync(path) : path;
	const before = exists ? parsed(file) : {};
	const after = mergeHooks(before, command);
	if (JSON.stringify(before) === JSON.stringify(after)) return { changed: false };
	const mode = exists ? statSync(file).mode & 0o777 : 0o600;
	const backup = exists ? `${file}.chamberlain-backup-${now}` : undefined;
	if (backup) copyNew(file, backup, mode);
	else mkdirSync(dirname(file), { recursive: true });
	replaceFile(file, `${JSON.stringify(after, null, 2)}\n`, mode);
	return { changed: true, ...(backup ? { backup } : {}) };
}
