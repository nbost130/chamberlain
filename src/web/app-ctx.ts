/** What the page's handlers run on: its dependencies, the context made from them, and how an item or card is shown. */
import type { WaitingCard } from "../core/adapter/adapter-waiting.ts";
import type { AutoOfferMode } from "../core/config/rulings-config.ts";
import { commandPointerContext, isCommandPointer } from "../core/items/card-hold.ts";
import { type QuestionState, questionStates } from "../core/items/questions.ts";
import { batchable } from "../core/items/questions-wake.ts";
import { redactSecretCard, redactSecretFields } from "../core/items/secret-fields.ts";
import type { Capability } from "../core/ops/capability.ts";
import { type Heard, hearWords } from "../core/ops/ruling-offer.ts";
import type { Clock } from "../core/ops/rulings.ts";
import type { Store } from "../core/store/store.ts";
import { assessCommand } from "../risk/command.ts";
import { riskView } from "../risk/index.ts";
import { createItemActions } from "./queue-actions.ts";
import type { Linker } from "./thread-links.ts";
import type { SendToThread, Waiting } from "./waiting.ts";

export type AppDeps = {
	/** The database the queue, rulings, claims and wakes live in. */
	store: Store;
	/** The state directory: where the evidence files live (the Store holds the rows that point to them). */
	state: string;
	/** Sends a thread-routed answer straight to its thread (threadSender in ./waiting.ts). Without it, every answer goes to the Steward. */
	sendToThread?: SendToThread;
	log: (event: string, data?: Record<string, unknown>) => void;
	/** Host header values accepted, e.g. "<tailscale-ip>:3790". A request for any other host is refused (DNS rebinding). */
	hosts: string[];
	/**
	 * The capability token every request to the API, an item's evidence and the page itself must prove it holds (src/core/ops/capability.ts). There is
	 * no way to leave it out: a page without one would answer anything that reaches its port.
	 */
	capability: Capability;
	/** Each card's thread link, and where `/open/<server>/<threadId>` sends a device (./thread-links.ts). Without it no card links to its thread. */
	links?: Linker;
	/** Cards waiting in other threads (src/web/waiting.ts). */
	mirror?: Pick<Waiting, "list" | "answer"> & Partial<Pick<Waiting, "dismiss" | "unreachable" | "secretRequest">>;
	/** A directory holding index.html, app.css, app.js, theme.js, inline.js and open.js; or `staticFiles`. */
	staticDir?: string;
	/** Each static file's path by the URL path it is served at (src/embedded.ts); wins over `staticDir`. */
	staticFiles?: Record<string, string>;
	testMode?: boolean;
	/** The clock the confirmation challenges and the rulings (what has expired) use. Default Date.now; tests move it. */
	now?: () => number;
	/**
	 * The ruling auto-offer's mode (`rulings.autoOffer.mode`, src/core/ops/ruling-offer.ts), read when the principal's words arrive. Absent or
	 * "off": an answer's note and a Direction's text are kept nowhere for it. The page only keeps the words; the daemon does the asking.
	 */
	autoOffer?: () => AutoOfferMode;
};

/** What every part of one page shares: its deps, the one-change-at-a-time chain, the background tasks and the queue's reads. */
export type Ctx = {
	d: AppDeps;
	serial: <T>(fn: () => Promise<T> | T) => Promise<T>;
	track: (p: Promise<unknown>) => void;
	background: Set<Promise<unknown>>;
	/** The delivery IDs whose direct send is running now. */
	sending: Set<string>;
	state: () => ReturnType<typeof questionStates>;
	clock: Clock;
	/** Snooze, un-snooze, direction and dismiss (./queue-actions.ts). */
	items: ReturnType<typeof createItemActions>;
	/** The principal's words, kept for the ruling auto-offer when it is on (`AppDeps.autoOffer`); off, a no-op. */
	hear: (h: Omit<Heard, "t">) => void;
};

export function makeCtx(d: AppDeps): Ctx {
	// One change at a time: two answers to the same item must not both see it open.
	let chain: Promise<unknown> = Promise.resolve();
	const serial = <T>(fn: () => Promise<T> | T): Promise<T> => {
		const p = chain.then(fn, fn);
		chain = p.catch(() => undefined);
		return p;
	};
	const background = new Set<Promise<unknown>>();
	// A rejected background task is logged, never left unhandled: the next heartbeat retries it.
	const track = (p: Promise<unknown>) => {
		const q = p.catch((e) => d.log("background-error", { error: String(e).slice(0, 200) }));
		background.add(q);
		q.finally(() => background.delete(q));
	};
	const clock: Clock = () => d.now?.() ?? Date.now();
	const hear = (h: Omit<Heard, "t">) => {
		hearWords(d.store, d.autoOffer?.() ?? "off", { ...h, t: clock() }, d.log);
	};
	return {
		d,
		serial,
		track,
		background,
		sending: new Set<string>(),
		// A snooze is read against the clock, so one whose time has passed is back on the active list.
		state: () => questionStates(d.store, clock()),
		clock,
		items: createItemActions({ store: d.store, clock, log: d.log, serial, hear }),
		hear,
	};
}

/** The page path that opens a thread, and the key that opens it and nothing else (src/core/ops/capability.ts `openKey`). */
const openOf = (d: AppDeps, open: string | undefined) => {
	const openKey = open && d.capability.openKey(open);
	return { ...(open ? { open } : {}), ...(openKey ? { openKey } : {}) };
};
const linkOf = (d: AppDeps, server: string, threadId: string | undefined) => {
	if (!threadId || !d.links) return {};
	const link = d.links.link(server, threadId);
	const open = d.links.openPath(server, threadId);
	const app = d.links.appLink(server, threadId);
	return { ...(link ? { link } : {}), ...openOf(d, open), ...(app ? { app } : {}) };
};
/**
 * A secret question's request in its thread, as the mirror's last reads show it (./waiting.ts `secretRequest`): `ended` once no secret
 * box waits there, so the card says the request expired instead of pointing at a box that is gone. Left out when the reads cannot tell.
 * The question stays open either way: the thread still needs the value, and only the thread can open a new box.
 */
const secretOf = (d: AppDeps, i: QuestionState) => {
	if (!i.secret || i.status !== "open") return {};
	const s = d.mirror?.secretRequest?.(i);
	return s ? { secretRequest: s } : {};
};
/**
 * The radar both views draw for an item's risk declaration, with its flag and chip (src/core/items/risk.ts). Never an overall score. The
 * recommendation rides on the item itself, and redactSecretFields drops both from a secret.
 */
const riskOf = (d: AppDeps, i: QuestionState) => {
	if (i.secret) return {};
	if (isCommandPointer(i)) {
		const live =
			i.status === "open"
				? d.mirror
						?.list()
						.find(
							(card) =>
								card.type === "approval" &&
								card.server === i.server &&
								card.threadId === i.threadId &&
								card.requestId === i.cardRequest,
						)
				: undefined;
		const { risk, recommendation } = live?.commandAssessment ?? (i.risk ? i : assessCommand({}));
		return {
			riskView: riskView(risk, "command"),
			recommendation,
			context: commandPointerContext(i.context),
		};
	}
	const r = riskView(i.risk);
	return r ? { riskView: r } : {};
};
export const view = (d: AppDeps, i: QuestionState) => ({
	...redactSecretFields(i),
	...linkOf(d, i.server, i.threadId),
	...secretOf(d, i),
	...riskOf(d, i),
	batchable: batchable(i),
});
/** A card read from a thread keeps the link its adapter gave; the page adds the path that opens it from a frame, and the app link. */
export const cardView = (d: AppDeps, c: WaitingCard) => {
	const safe = redactSecretCard(c);
	const open = d.links?.openPath(safe.server, safe.threadId);
	const app = d.links?.appLink(safe.server, safe.threadId);
	const { commandAssessment, ...card } = safe;
	const assessment = card.type === "approval" ? (commandAssessment ?? assessCommand({})) : undefined;
	return {
		...card,
		...openOf(d, open),
		...(app ? { app } : {}),
		...(assessment
			? { riskView: riskView(assessment.risk, "command"), recommendation: assessment.recommendation }
			: {}),
	};
};

// ---- a thread-routed answer's direct send -------------------------------------------------------------
