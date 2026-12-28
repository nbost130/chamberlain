/**
 * The deployer's work on the units and the checkout (scripts/auto-deploy.ts, #255): stopping every unit and checking each is down, moving
 * the checkout, and starting the units in order, each watched for the settle time, then the page probed and every unit sampled again.
 * Each step answers a reason it failed, or undefined.
 */
import type { Host, Opts } from "./deploy-lib.ts";

const systemctl = (host: Host, ...args: string[]) => host.run(["systemctl", "--user", ...args]);
const show = async (host: Host, unit: string, prop: string) =>
	(await systemctl(host, "show", unit, "-p", prop, "--value")).out;
// A count systemd did not give (an empty or odd answer) is undefined, never 0: Number("") would read as no restarts.
const restarts = async (host: Host, unit: string) => {
	const out = await show(host, unit, "NRestarts");
	return /^\d+$/.test(out) ? Number(out) : undefined;
};

/** Every unit stopped, last first, and each one seen down: a unit still up would hold the ledger open under a checkout or a restore. */
export async function stopAll(host: Host, o: Opts): Promise<string | undefined> {
	for (const u of [...o.units].reverse()) {
		const r = await systemctl(host, "stop", u);
		if (r.code !== 0) return `${u} did not stop: ${r.out}`;
	}
	for (const u of o.units) {
		const state = await show(host, u, "ActiveState");
		if (state !== "inactive" && state !== "failed") return `${u} is ${state || "unknown"} after it was stopped`;
	}
	return undefined;
}

/** One unit, started and watched for the settle time: healthy when it is active and systemd counted no restart since the start. */
async function startHealthy(
	host: Host,
	o: Opts,
	unit: string,
	counts: Map<string, number>,
): Promise<string | undefined> {
	const started = await systemctl(host, "start", unit);
	if (started.code !== 0) return `${unit} did not start: ${started.out}`;
	const before = await restarts(host, unit);
	if (before === undefined) return `${unit}'s restart count cannot be read`;
	counts.set(unit, before);
	await host.sleep(o.settleMs);
	return unitHealthy(host, unit, before);
}
async function unitHealthy(host: Host, unit: string, before: number): Promise<string | undefined> {
	const state = await show(host, unit, "ActiveState");
	if (state !== "active") return `${unit} is ${state || "unknown"}`;
	if ((await restarts(host, unit)) !== before) return `${unit} restarted`;
	return undefined;
}

/** The page answers at all (a 401 for want of a key counts: it is serving), tried for the settle time before giving up. */
async function pageHealthy(host: Host, o: Opts): Promise<string | undefined> {
	let status = 0;
	for (let k = 0; k < 5; k++) {
		status = await host.probe(o.page);
		if (status >= 200 && status < 500) return undefined;
		await host.sleep(o.settleMs / 5);
	}
	return `the page at ${o.page} answered ${status || "nothing"}`;
}

/** Every unit started in order and watched, the page probed, then every unit sampled again: one that fell over while the page settled fails. */
export async function startAll(host: Host, o: Opts): Promise<string | undefined> {
	const counts = new Map<string, number>();
	for (const u of o.units) {
		const bad = await startHealthy(host, o, u, counts);
		if (bad) return bad;
	}
	const page = await pageHealthy(host, o);
	if (page) return page;
	for (const u of o.units) {
		const bad = await unitHealthy(host, u, counts.get(u) ?? 0);
		if (bad) return `${bad} after the page came up`;
	}
	return undefined;
}

/** Stops every unit, moves the checkout to `sha`, installs when the lockfile changed, and starts them in order. */
export async function switchTo(host: Host, o: Opts, sha: string, install: boolean): Promise<string | undefined> {
	const stopped = await stopAll(host, o);
	if (stopped) return stopped;
	const moved = await host.run(["git", "checkout", "-q", "--detach", sha], o.checkout);
	if (moved.code !== 0) return `git checkout ${sha} failed: ${moved.out}`;
	if (install) {
		const r = await host.run([process.execPath, "install", "--frozen-lockfile"], o.checkout);
		if (r.code !== 0) return `bun install failed: ${r.out}`;
	}
	return startAll(host, o);
}
