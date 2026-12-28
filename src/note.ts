/**
 * A thread's report to the Steward, held for the Steward's next idle moment (src/core/delivery/note.ts):
 *
 *   chamberlain note --from "<thread title>" [--thread <thread id>] [--server <name>] '<text>'
 *   chamberlain note --from "<thread title>" ... -        (the text on stdin)
 *
 * Use it in place of a t3_thread_send to the Steward for a report that needs no reply now: a status, a result, a batch of PR heads. A busy
 * Steward gets it in its next digest instead of as one more queued turn. It runs on the Steward's machine, against the daemon's state
 * directory; from another machine run it there over ssh.
 * Prints the delivery id. Exits 0 held, or the same note was sent before and is held, pending or delivered; 2 usage or a malformed note; 3 no
 * live daemon here (or a database from a newer Chamberlain); 4 a state directory that is not private; 5 the same note was sent before and
 * given up (cancelled, or dead-lettered) without a confirmed delivery, or rode in an attempt nobody confirmed, and is not sent again under this id.
 */
import { parseArgs } from "node:util";
import { selfCommand } from "./core/config/config.ts";
import { startup } from "./core/config/migrate.ts";
import { type NoteState, noteGivenUp, queueNote } from "./core/delivery/note.ts";
import { defaultStore } from "./core/store/default-store.ts";

/**
 * The exit code for a repeat whose earlier copy was given up: not 0, so a caller that trusts the receipt does not drop the report, and not
 * one startup already uses (2 config, 3 too new, 4 insecure mode), so it means only this.
 */
export const EXIT_GIVEN_UP = 5;

/** What an earlier copy that is still on its way, or arrived, is called in the receipt. */
const ON_ITS_WAY: Record<Exclude<NoteState, "cancelled" | "dead_letter">, string> = {
	held: "held for the Steward",
	pending: "pending: the relay is sending it",
	delivered: "delivered to the Steward",
};

/**
 * Pure: what a repeated note whose earlier copy was given up says. Neither state proves the note never arrived (a reply lost after T3 took it
 * looks the same), so it asks for a look at the Steward's thread first. `carrier` is the wake that carries it, the id `wakes retry` takes.
 */
export function givenUpText(
	deliveryId: string,
	state: "cancelled" | "dead_letter",
	carrier = deliveryId,
	wakes = selfCommand("wakes"),
): string {
	const inWake = carrier === deliveryId ? "" : ` (in wake ${carrier})`;
	const look = "Look at the Steward's thread first: it may have arrived.";
	return state === "dead_letter"
		? `note: ${deliveryId} was sent before and dead-lettered${inWake}: it was not confirmed delivered, and nothing sends it again on its own. ${look} If it did not, run \`${wakes} retry ${carrier}\` (it refuses a wake too large to send), or send the report with t3_thread_send.`
		: `note: ${deliveryId} was sent before and cancelled${inWake}: it was not confirmed delivered, and nothing sends it again under this id. ${look} If it did not, send the report with t3_thread_send, or reword it so it is a new note.`;
}

/** Pure: what a repeated note says when the wake it rode in ended and nothing confirmed that attempt: the wake's own outcome does not answer for the note. */
export const unconfirmedText = (deliveryId: string, state: NoteState, carrier: string): string =>
	`note: ${deliveryId} was sent before, in an attempt of the wake ${carrier} that was never confirmed (that wake is ${state}). Nothing sends the note again. Look at the Steward's thread first: it may have arrived. If it did not, send the report with t3_thread_send, or reword it so it is a new note.`;

const USAGE = "usage: note --from <thread title> [--thread <thread id>] [--server <name>] '<text>' | -";

async function readArgs(argv: string[]) {
	const { values, positionals } = parseArgs({
		args: argv,
		options: { from: { type: "string" }, thread: { type: "string" }, server: { type: "string" } },
		allowPositionals: true,
	});
	const [arg, ...rest] = positionals;
	if (!values.from || arg === undefined || rest.length) return undefined;
	const text = arg === "-" ? await Bun.stdin.text() : arg;
	return {
		from: values.from,
		text,
		...(values.thread ? { thread: values.thread } : {}),
		...(values.server ? { server: values.server } : {}),
	};
}

export async function main(argv: string[] = process.argv.slice(2)) {
	let note: Awaited<ReturnType<typeof readArgs>>;
	try {
		note = await readArgs(argv);
	} catch (e) {
		console.error(`note: ${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
		process.exitCode = 2;
		return;
	}
	if (!note) {
		console.error(USAGE);
		process.exitCode = 2;
		return;
	}
	startup();
	const store = defaultStore();
	try {
		const r = queueNote(store, note);
		if (!r.ok) {
			console.error(r.error);
			process.exitCode = r.code;
			return;
		}
		if (r.status === "held") {
			console.log(`${r.deliveryId} held for the Steward: it goes when the Steward is idle, or in its next digest`);
			return;
		}
		if (r.unconfirmed) {
			console.error(unconfirmedText(r.deliveryId, r.state, r.carrier ?? r.deliveryId));
			process.exitCode = EXIT_GIVEN_UP;
			return;
		}
		if (noteGivenUp(r.state)) {
			console.error(givenUpText(r.deliveryId, r.state, r.carrier));
			process.exitCode = EXIT_GIVEN_UP;
			return;
		}
		console.log(`${r.deliveryId} was sent before and is ${ON_ITS_WAY[r.state]}: this same note goes once`);
	} finally {
		store.close();
	}
}

if (import.meta.main) void main();
