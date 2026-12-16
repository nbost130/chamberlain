/** One server's watcher, second layer: drafting what a wake says, by the kind of fire, and what recovery makes of a failure. */
import type { ThreadState } from "../adapter/adapter.ts";
import { has } from "../adapter/adapter-conformance.ts";
import type { WaitingItem, WaitingRead } from "../adapter/adapter-waiting.ts";
import { type Candidate, endKind, questionText, reportKey, routeNeedsInput } from "../decide/decide.ts";
import { cardWaitOf, holdCard } from "../items/card-hold.ts";
import type { Question } from "../items/questions.ts";
import { readAfk } from "../ops/afk-held.ts";
import { type InstructionRead, skipEvent } from "../ops/history.ts";
import { outcomeOf } from "../ops/recover.ts";
import type { Handling } from "../ops/recover-state.ts";
import { type ReportOutcome, settleReport } from "../report.ts";
import { clip, type Draft, type Fire, settledNote, waitNoteFor } from "./engine-support.ts";
import { WatcherReads } from "./engine-watcher-reads.ts";
import { readFreshness } from "./failure-freshness.ts";

/** The longest a failed wake whose freshness cannot be read waits before the next read. */
const FAILED_HOLD_MAX_MS = 5 * 60_000;

export abstract class WatcherDrafts extends WatcherReads {
	/** Debounce a candidate into a fire, after `ms` when given (implemented by Watcher). */
	protected abstract schedule(c: Candidate, ms?: number): void;
	/** Failed fires held because the freshness read threw: how many reads in a row have failed, by candidate key. */
	protected failedHolds = new Map<string, number>();

	/** Decides a key now, for this fire and for any other that asks; the notification itself is written by the commit below. */
	protected stage(mine: string[], k: string) {
		this.core.staged.add(k);
		if (!mine.includes(k)) mine.push(k);
	}

	/** Fills in what the wake will say for the kind of fire; false when the fire ends here with no wake. */
	protected async draftWake(f: Fire, ended: InstructionRead | undefined): Promise<boolean> {
		const { c, live, draft, mine } = f;
		if (c.kind === "turn_ended") return this.draftTurnEnded(f, ended as InstructionRead);
		if (c.kind === "needs_input") return this.draftNeedsInput(live, draft, mine);
		if (c.kind === "failed") return this.draftFailed(f);
		return true;
	}

	/** With no history to read, nothing says who instructed a thread: every top-level turn end is its own report. */
	protected reportOf(c: Candidate, key: string | undefined) {
		return this.inspect ? key : this.core.notified.has(c.key) ? undefined : c.key;
	}

	protected async draftTurnEnded(f: Fire, read: InstructionRead): Promise<boolean> {
		const { c, live, draft } = f;
		const runId = this.endedRun(c);
		// A hung child must not swallow a report, so the wait below covers it. It stays no reason to wake anyone yet.
		const children =
			this.liveChildren(live.id) > 0 ||
			(await this.subagents(live.id).catch(this.readFailed("subagents", live.id, 0))) > 0;
		draft.excerpt = await this.lastMessage(c.thread.id, runId).catch(this.readFailed("last message", live.id, ""));
		const kind = endKind(draft.excerpt);
		draft.stalled = kind === "stall";
		if (!children && kind !== "plain") return true;
		return this.settleTurn(f, read, children);
	}

	/** The completed run's final on the draft, scoped when the candidate names a run. */
	protected async fillReportExcerpt(f: Fire) {
		const { c, live, draft } = f;
		draft.excerpt = await this.lastMessage(live.id, this.endedRun(c)).catch(
			this.readFailed("last message", live.id, draft.excerpt),
		);
		draft.reported = true;
	}

	/** Stages a clean completion's report at once: no quiet window, and a later human message cannot cancel it. */
	protected async stageClean(f: Fire, due: string | { key: string; work: string }): Promise<boolean> {
		const { draft, mine } = f;
		const key = typeof due === "string" ? due : due.key;
		const work = typeof due === "string" ? "" : due.work;
		if (this.core.notified.has(key)) return false;
		this.stage(mine, key);
		draft.idleLine = work;
		draft.stalled = false;
		await this.fillReportExcerpt(f);
		return true;
	}

	/** The wait that lets a finished turn's report settle (a PR update often follows); false when there is nothing to report. */
	protected async settleTurn(f: Fire, read: InstructionRead, children: boolean): Promise<boolean> {
		const { c, live, draft, mine } = f;
		const { notified, t } = this.core;
		// Each finished turn restarts the window: the wake belongs to the last turn, not the first.
		const due = this.reportOf(c, reportKey(read.items, read.byMachine, notified)) ?? (await this.idleWork(live, read));
		// A failed read can't say the turn has nothing to report, so it goes on to the read after the wait.
		if (!due && read.state !== "failed") {
			this.log(children ? "skip-children-running" : skipEvent(read, "skip-turn-ended"), {
				server: this.srv.name,
				threadId: c.thread.id,
			});
			return false;
		}
		// Nothing still running: queue after the ordinary debounce. Do not wait out the quiet window (issue #72).
		if (due && !children && live.backgroundWork === 0) return this.stageClean(f, due);
		// No await from here to the set: an ssh check above can outlast another fire's whole window.
		const waiting = this.quietUntil.has(live.id);
		this.quietUntil.set(live.id, Date.now() + t.quietMs);
		if (waiting) return false;
		const settled = await this.awaitQuiet(c, live);
		if (!settled.wake) {
			this.log(settled.event, { server: this.srv.name, threadId: live.id });
			return false;
		}
		draft.waitNote = settledNote(settled);
		draft.idleLine = settled.work;
		draft.stalled = false;
		if (notified.has(settled.key)) return false;
		this.stage(mine, settled.key);
		await this.fillReportExcerpt(f);
		return true;
	}

	/** Waits out the quiet window of a finished turn, and says whether the report is still due. */
	protected awaitQuiet(c: Candidate, live: ThreadState): Promise<ReportOutcome> {
		const runId = this.endedRun(c);
		return settleReport({
			now: () => Date.now(),
			sleep: (ms) => Bun.sleep(ms),
			quietUntil: () => this.quietUntil.get(live.id) ?? 0,
			state: () => this.states.get(live.id),
			children: async () =>
				this.liveChildren(live.id) + (await this.subagents(live.id).catch(this.readFailed("subagents", live.id, 0))),
			oldCards: () => this.oldCards.get(live.id) ?? new Set(),
			read: () => this.instructionRead(live.id, runId),
			reportKey: (r) => this.reportOf(c, reportKey(r.items, r.byMachine, this.core.notified)),
			idleWork: (th, r) => this.idleWork(th, r),
		}).finally(() => this.quietUntil.delete(live.id));
	}

	/** A request is seen once per (server, request ID): two servers may use the same request ID. */
	protected reqKey(requestId: string) {
		return `req:${this.srv.name}:${requestId}`;
	}

	/** What the thread waits on now; the projection can lag the status by a moment, so an empty answer is read once more. */
	protected async readWaiting(live: ThreadState): Promise<WaitingRead> {
		let read = await this.waitingRead(live.id);
		// The projection can lag the status by a moment: look once more before calling the wait empty.
		if (this.inspect && read.ok && !read.cards.length && !live.pendingRequestId) {
			await Bun.sleep(this.core.t.lagMs);
			read = await this.waitingRead(live.id);
		}
		// A failed read is not "nothing waiting": it is logged, and the thread's own status is the request, so it still wakes.
		if (!read.ok)
			this.log("read-failed", { server: this.srv.name, threadId: live.id, what: "waiting items", error: read.reason });
		return read;
	}

	protected async draftNeedsInput(live: ThreadState, draft: Draft, mine: string[]): Promise<boolean> {
		if (!live.pendingRequestId && live.status !== "waiting") return false;
		const read = await this.readWaiting(live);
		const items: WaitingItem[] = read.ok ? read.cards : [];
		// With nothing to read, or a card item the adapter had to skip, the thread's own status is the request: a skipped card
		// must not read as "nothing waiting".
		const route = routeNeedsInput(
			items,
			Boolean(live.pendingRequestId) || !this.inspect || !read.ok || Boolean(read.ignored?.length),
			Boolean(readAfk(this.core.store)),
		);
		if (route === "skip-empty") {
			this.log("skip-empty-wait", { server: this.srv.name, threadId: live.id });
			return false;
		}
		if (route === "hold") {
			for (const i of items.filter((x) => !this.core.notified.has(this.reqKey(x.requestId))))
				await this.holdCard(live, i);
			return false;
		}
		const fresh = items.filter((i) => !this.core.notified.has(this.reqKey(i.requestId)));
		if (items.length && !fresh.length) {
			this.log("skip-request-seen", { server: this.srv.name, threadId: live.id });
			return false;
		}
		for (const i of fresh) this.stage(mine, this.reqKey(i.requestId));
		draft.waitNote = waitNoteFor(fresh, this.adapter);
		// Carrying the question saves the Steward a thread read on most wakes.
		draft.question = questionText(fresh.flatMap((i) => i.questions));
		draft.excerpt = await this.lastMessage(live.id).catch(this.readFailed("last message", live.id, ""));
		// A card in a thread the principal is writing in waits for their window before the Steward is woken for it (engine-active-hold.ts).
		const park = await this.core.activeHold.plan(
			live.id,
			this.srv.name,
			this.adapter,
			fresh.map((i) => i.requestId),
		);
		if (park) draft.park = park;
		return true;
	}

	/** Holds one card for the operator's return, and files the pointer question that leads to it. */
	async holdCard(live: ThreadState, i: WaitingItem) {
		const filed = this.recordCardHold(live, i);
		this.log("held-by-daemon", { server: this.srv.name, threadId: live.id, kind: i.type });
		await this.postPointer(live, filed);
	}

	/**
	 * The record half of a card hold: that the request was seen, the question that points to the card and the hold the operator will read are one
	 * transaction (a crash between them would leave the request marked seen with nothing on the queue or held), and it joins the caller's
	 * transaction when it has one. Only the card's kind, request ID and label travel (card-hold.ts); its questions and any value never do. Returns the
	 * pointer question to post, which `postPointer` does outside the transaction.
	 */
	recordCardHold(live: ThreadState, i: WaitingItem): Question | undefined {
		const { store } = this.core;
		let filed: Question | undefined;
		store.tx(() => {
			this.core.markNotified(this.reqKey(i.requestId));
			filed = holdCard(store, cardWaitOf(i, { thread: live.title, server: this.srv.name, threadId: live.id })).question;
		});
		return filed;
	}

	/** The post half: a new pointer question is shown where the operator reads, like any other; a secret's never is. Best effort: it is on the queue page either way. */
	async postPointer(live: ThreadState, filed: Question | undefined) {
		if (filed && !filed.secret && !this.core.DRY) await this.postCardQuestion(live, filed);
	}

	protected async postCardQuestion(live: ThreadState, filed: Question) {
		await this.adapter.post(filed, {}).then(
			(r) => {
				if (!r.ok)
					this.log("card-question-post-failed", {
						server: this.srv.name,
						threadId: live.id,
						detail: clip(r.detail, 200),
					});
			},
			(e) =>
				this.log("card-question-post-failed", {
					server: this.srv.name,
					threadId: live.id,
					detail: String(e).slice(0, 200),
				}),
		);
	}

	protected async draftFailed({ c, live, draft }: Fire): Promise<boolean> {
		const held = this.failedHolds.get(c.key) ?? 0;
		this.failedHolds.delete(c.key);
		if (live.status !== "failed") return false;
		const fresh = await readFreshness(this.adapter.inspect, live.id).catch((e: unknown) => {
			this.holdFailed(c, held + 1, e);
			return "held" as const;
		});
		if (fresh !== "send") return false;
		const h = await this.recover(live);
		if (h.stop) return false;
		if (h.note) draft.waitNote = h.note;
		if (h.what) draft.failedWhat = h.what;
		return true;
	}

	/**
	 * A failure that could not be read is held, not dropped: decide() names a failure once, on the transition, so the same fire is tried
	 * again, backing off from the debounce to FAILED_HOLD_MAX_MS, until a read says send, wait or cancel (or the thread moves on).
	 */
	protected holdFailed(c: Candidate, reads: number, e: unknown) {
		this.failedHolds.set(c.key, reads);
		const ms = Math.min(this.core.t.debounceMs * 2 ** reads, FAILED_HOLD_MAX_MS);
		this.log("read-failed", {
			server: this.srv.name,
			threadId: c.thread.id,
			what: "failure freshness",
			error: String(e).slice(0, 200),
		});
		this.schedule(c, ms);
	}

	/**
	 * Stalled-thread recovery for one failed thread (src/core/ops/recover.ts). It either settles the failure without a wake (a retry is
	 * scheduled, the outage breaker holds, it was seen already), or says how the ordinary failed wake should read. An adapter that
	 * cannot read a failure or send, a dry run, and a recovery turned off all keep the wake exactly as it was.
	 */
	protected async recover(live: ThreadState): Promise<{ stop?: true; note?: string; what?: string }> {
		const forced = this.forced.get(live.id);
		if (forced) {
			this.forced.delete(live.id);
			return { note: forced.note };
		}
		const recovery = this.core.recovery;
		if (
			!recovery ||
			this.core.DRY ||
			!this.adapter.inspect?.failure ||
			!this.adapter.inspect.look ||
			!has(this.adapter, "send")
		)
			return {};
		const h: Handling = await recovery.onFailure(live);
		const o = outcomeOf(h, { thread: live.title, server: this.srv.name, threadId: live.id }, this.core.timing);
		if (o.ask) await this.core.raise(o.ask);
		return {
			...(o.stop ? { stop: true as const } : {}),
			...(o.note ? { note: o.note } : {}),
			...(o.what ? { what: o.what } : {}),
		};
	}
}
