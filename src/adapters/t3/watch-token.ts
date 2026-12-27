import { statSync } from "node:fs";
import type { AdapterEnv, WatchSink } from "../../core/adapter/adapter.ts";
import { secretPath } from "../../core/config/layout.ts";
import { SECRETS_DIR } from "../../core/config/layout-schema.ts";
import { alarms } from "../../core/messages.ts";
import { READ_TOKEN_TTL_DAYS, renewReadToken } from "./renew-token.ts";
import { TicketRefused } from "./rpc.ts";
import type { T3Server } from "./server.ts";

const DAY_MS = 86_400_000;
const FIRST_DELAY_MS = 60_000;
const MAX_DELAY_MS = 3_600_000;

/** The watcher shares one renewal attempt and cooldown between its age check and ticket failures. */
export class WatchToken {
	revision = 0;
	private renewing: Promise<boolean> | undefined;
	private renewAfter = 0;
	private renewDelay = FIRST_DELAY_MS;

	constructor(
		private env: Pick<AdapterEnv, "conf" | "alarm">,
		private server: T3Server,
		private renew = renewReadToken,
	) {}

	/** Legacy tokens still get the original 25-day alarm. Config migrations preserve their mtime. */
	private ageAlarm() {
		const { tokenMaxAgeDays, autoRenewTokens, tokenFile, name } = this.server;
		const maxAge = tokenMaxAgeDays ?? (autoRenewTokens ? READ_TOKEN_TTL_DAYS - 5 : 25);
		if (maxAge === 0) return;
		try {
			const path = secretPath(this.env.conf, tokenFile);
			if (!path) return;
			const ageDays = (Date.now() - statSync(path).mtimeMs) / DAY_MS;
			if (ageDays <= maxAge) return;
			const shown = path.startsWith(`${this.env.conf}/${SECRETS_DIR}/`) ? `${SECRETS_DIR}/${tokenFile}` : tokenFile;
			return alarms.tokenExpiring(name, Math.round(ageDays), shown);
		} catch {
			/* a missing file already fails the session loudly */
		}
	}

	async checkAge(sink: WatchSink, signal: AbortSignal): Promise<boolean> {
		const alarm = this.ageAlarm();
		if (!alarm || signal.aborted) return false;
		if (await this.tryRenew(sink, signal, "age")) return true;
		if (!signal.aborted && this.ageAlarm()) this.env.alarm(`token:${this.server.name}`, alarm.title, alarm.summary);
		return false;
	}

	async sessionFailed(error: unknown, sink: WatchSink, signal: AbortSignal) {
		if (error instanceof TicketRefused && error.status === 401) await this.tryRenew(sink, signal, "401");
	}

	sessionOpened() {
		this.renewDelay = FIRST_DELAY_MS;
	}

	private async tryRenew(sink: WatchSink, signal: AbortSignal, reason: "age" | "401"): Promise<boolean> {
		if (!this.server.autoRenewTokens || signal.aborted) return false;
		if (this.renewing) return this.renewing;
		if (Date.now() < this.renewAfter) return false;
		this.renewAfter = Date.now() + this.renewDelay;
		this.renewDelay = Math.min(MAX_DELAY_MS, this.renewDelay * 2);
		this.renewing = this.renew(this.env.conf, this.server, signal).then(
			() => {
				this.revision++;
				sink.log("token-renewed", { server: this.server.name, reason });
				return true;
			},
			() => {
				if (!signal.aborted) sink.log("token-renew-failed", { server: this.server.name, reason });
				return false;
			},
		);
		try {
			return await this.renewing;
		} finally {
			this.renewing = undefined;
		}
	}
}
