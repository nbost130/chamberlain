/** The once-a-minute housekeeping checks, split out so engine-core-work.ts stays inside the file-length limit. */
import type { Log } from "../log.ts";
import { type AlarmText, alarms } from "../messages.ts";

type HousekeepingHost = {
	log: Log;
	healthTick: (() => Promise<unknown>) | undefined;
	usageTick: (() => Promise<unknown>) | undefined;
	DRY: boolean;
	d: { overheadTick?: () => Promise<unknown> };
	idleParents: { tick(): Promise<void> };
	undelivered: { tick(): Promise<void> };
	preparePr: { tick(): Promise<void> };
	fleetReplenish: { tick(): Promise<void> };
	sweep: { tick(): Promise<void> };
	holdReconcileTick(): Promise<unknown>;
	rulingsTick(): Promise<void>;
	drainDesk(): void;
	auditDesk(): void;
	prBatchTick(): Promise<void>;
	raiseAlarm(key: string, a: AlarmText): void;
};

/** A check's failure, logged under its event with the error clipped to 200 characters. */
const failed = (log: Log, event: Parameters<Log>[0], extra?: Record<string, unknown>) => (e: unknown) =>
	log(event, { ...extra, error: String(e).slice(0, 200) });

export function housekeepingPass(host: HousekeepingHost, checks: Promise<unknown>[]): void {
	const { log, healthTick, usageTick } = host;
	checks.push(host.holdReconcileTick());
	checks.push(host.rulingsTick());
	host.drainDesk();
	host.auditDesk();
	if (!host.DRY && healthTick)
		checks.push(healthTick().catch((e) => log("steward-health-error", { error: String(e) })));
	if (usageTick) checks.push(usageTick().catch(failed(log, "steward-usage-error")));
	if (!host.DRY && host.d.overheadTick)
		checks.push(host.d.overheadTick().catch(failed(log, "overhead-error", { stage: "tick" })));
	checks.push(host.idleParents.tick().catch(failed(log, "idle-parents-error")));
	checks.push(host.undelivered.tick().catch(failed(log, "undelivered-message-error")));
	checks.push(host.preparePr.tick().catch(failed(log, "prepare-pr-error")));
	checks.push(host.prBatchTick().catch(failed(log, "pr-batch-error")));
	checks.push(host.fleetReplenish.tick().catch(failed(log, "fleet-replenish-error")));
	checks.push(
		host.sweep.tick().catch((e) => {
			log("sweep-error", { error: String(e) });
			host.raiseAlarm("sweep", alarms.sweepFailed());
		}),
	);
}
