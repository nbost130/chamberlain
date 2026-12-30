/** The once-a-minute housekeeping checks, split out so engine-core-work.ts stays inside the file-length limit. */
import type { Outbox } from "../delivery/deliver.ts";
import { drainDeskPass } from "../desk/alert-triage-engine.ts";
import { type DeskCheck, deskAuditPass } from "../desk/desk-audit.ts";
import type { Log } from "../log.ts";
import { type AlarmText, alarms } from "../messages.ts";
import type { Store } from "../store/store.ts";
import type { deskLaneOf } from "./engine-support.ts";

/** A check's failure, logged under its event with the error clipped to 200 characters. */
const failed = (log: Log, event: Parameters<Log>[0], extra?: Record<string, unknown>) => (e: unknown) =>
	log(event, { ...extra, error: String(e).slice(0, 200) });

export type HousekeepingTicks = {
	store: Store;
	outbox: Outbox;
	conf: string;
	log: Log;
	healthTick: (() => Promise<unknown>) | undefined;
	usageTick: (() => Promise<unknown>) | undefined;
	dry: boolean;
	overheadTick: (() => Promise<unknown>) | undefined;
	idleParents: { tick(): Promise<void> };
	undelivered: { tick(): Promise<void> };
	preparePr: { tick(): Promise<void> };
	fleetReplenish: { tick(): Promise<void> };
	sweep: { tick(): Promise<void> };
	deskLane: ReturnType<typeof deskLaneOf>;
	deskCheck: DeskCheck | undefined;
	alarm: (key: string, title: string, summary: string) => void;
	clearAlarm: (key: string) => void;
	now: () => number;
	holdReconcileTick(): Promise<unknown>;
	rulingsTick(): Promise<void>;
	prBatchTick(): Promise<void>;
	raiseAlarm(key: string, a: AlarmText): void;
};

function drainDesk(t: HousekeepingTicks): void {
	drainDeskPass({
		store: t.store,
		outbox: t.outbox,
		conf: t.conf,
		DRY: t.dry,
		deskLane: t.deskLane,
		log: t.log,
		alarm: t.alarm,
		clearAlarm: t.clearAlarm,
		now: t.now,
	});
}

function auditDesk(t: HousekeepingTicks): void {
	const { turns } = t.deskLane ?? {};
	if (!turns || !t.deskCheck) return;
	try {
		deskAuditPass({
			store: t.store,
			turns,
			check: t.deskCheck,
			alarm: t.alarm,
			log: t.log,
			now: t.now,
		});
	} catch (e) {
		t.log("desk-audit-error", { error: String(e).slice(0, 200) });
	}
}

export function housekeepingPass(ticks: HousekeepingTicks, checks: Promise<unknown>[]): void {
	const { log, healthTick, usageTick } = ticks;
	checks.push(ticks.holdReconcileTick());
	checks.push(ticks.rulingsTick());
	drainDesk(ticks);
	auditDesk(ticks);
	if (!ticks.dry && healthTick)
		checks.push(healthTick().catch((e) => log("steward-health-error", { error: String(e) })));
	if (usageTick) checks.push(usageTick().catch(failed(log, "steward-usage-error")));
	if (!ticks.dry && ticks.overheadTick)
		checks.push(ticks.overheadTick().catch(failed(log, "overhead-error", { stage: "tick" })));
	checks.push(ticks.idleParents.tick().catch(failed(log, "idle-parents-error")));
	checks.push(ticks.undelivered.tick().catch(failed(log, "undelivered-message-error")));
	checks.push(ticks.preparePr.tick().catch(failed(log, "prepare-pr-error")));
	checks.push(ticks.prBatchTick().catch(failed(log, "pr-batch-error")));
	checks.push(ticks.fleetReplenish.tick().catch(failed(log, "fleet-replenish-error")));
	checks.push(
		ticks.sweep.tick().catch((e) => {
			log("sweep-error", { error: String(e) });
			ticks.raiseAlarm("sweep", alarms.sweepFailed());
		}),
	);
}
