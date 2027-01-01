/** What `models status`, `doctor` and `catalog` report, and the whitelist everything they print goes through. */
import { legacyThread } from "../config/layout-legacy.ts";
import { isObject, THREADS, type ThreadKey } from "../config/layout-schema.ts";
import type { PrepareReason } from "../delivery/preflight.ts";

const CHECKS = ["catalog", "signIn", "quota", "options", "secretFiles", "deskPolicy"] as const;
export type CheckName = (typeof CHECKS)[number];
export type Check = "ok" | "fail" | "skip";
export type RoleReport = {
	role: string;
	adapter?: string;
	provider?: string;
	model?: string;
	profile?: string;
	fallbacks: { instanceId: string; model: string }[];
	ready: boolean;
	reason?: PrepareReason;
	checks: Record<CheckName, Check>;
};
export type SafeCatalog = {
	server: string;
	providers: {
		instanceId: string;
		driver?: string;
		enabled: boolean;
		installed: boolean;
		availability?: string;
		authStatus?: string;
		models: { slug: string; options: { id: string; type: string; values: string[] }[] }[];
	}[];
};

const IDENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const CREDENTIAL = /^(?:sk-|pk-|rk-|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|xox[abprs]-|AKIA|ASIA|Bearer)/i;
const AUTH = ["authenticated", "unauthenticated", "unknown"] as const;
const AVAIL = ["available", "unavailable"] as const;
const OPTION_TYPES = ["select", "boolean"] as const;
const ADAPTERS = ["t3", "claude-cli", "openai-chat"] as const;

export const skipChecks = (): Record<CheckName, Check> =>
	Object.fromEntries(CHECKS.map((name) => [name, "skip"])) as Record<CheckName, Check>;

const safe = (v: unknown) =>
	typeof v === "string" && IDENT.test(v) && !CREDENTIAL.test(v) && !v.includes("@") ? v : "[redacted]";
const oneOf = (v: unknown, allowed: readonly string[]) =>
	typeof v === "string" && allowed.includes(v) ? v : "[redacted]";

export const configRow = (role: string): RoleReport => ({
	role,
	fallbacks: [],
	ready: false,
	reason: "config",
	checks: { ...skipChecks(), catalog: "fail" },
});

export function safeReport(row: RoleReport): RoleReport {
	return {
		...row,
		...(row.adapter ? { adapter: oneOf(row.adapter, ADAPTERS) } : {}),
		...(row.provider ? { provider: safe(row.provider) } : {}),
		...(row.model ? { model: safe(row.model) } : {}),
		...(row.profile ? { profile: safe(row.profile) } : {}),
		fallbacks: row.fallbacks.map(({ instanceId, model }) => ({ instanceId: safe(instanceId), model: safe(model) })),
	};
}

type CatalogOption = { id: string; type: string; options?: readonly { id: string }[] };
type CatalogModel = { slug: string; capabilities?: { optionDescriptors?: readonly CatalogOption[] } | null };
/** A backend's catalog, as far as it is printed. Fields not named here never leave. */
type RawCatalog = {
	providers: readonly {
		instanceId: string;
		driver?: string;
		enabled?: boolean;
		installed?: boolean;
		availability?: string;
		auth?: { status?: string };
		models?: readonly CatalogModel[];
	}[];
};

export function projectCatalog(server: string, catalog: RawCatalog): SafeCatalog {
	return {
		server: safe(server),
		providers: catalog.providers.map((provider) => ({
			instanceId: safe(provider.instanceId),
			...(provider.driver ? { driver: safe(provider.driver) } : {}),
			enabled: provider.enabled === true,
			installed: provider.installed === true,
			...(provider.availability ? { availability: oneOf(provider.availability, AVAIL) } : {}),
			...(provider.auth?.status ? { authStatus: oneOf(provider.auth.status, AUTH) } : {}),
			models: (provider.models ?? []).map((model) => ({
				slug: safe(model.slug),
				options: (model.capabilities?.optionDescriptors ?? []).map((option) => ({
					id: safe(option.id),
					type: oneOf(option.type, OPTION_TYPES),
					values: (option.options ?? []).map((value) => safe(value.id)),
				})),
			})),
		})),
	};
}

/** What one diagnostic run reads from, and what the backend keeps for its length (a catalog fetched once). */
export type Inspection = {
	conf: string;
	doc: Record<string, unknown> | undefined;
	cache: Map<string, Promise<unknown>>;
};
export type Verdict = { ready: boolean; reason?: PrepareReason; checks: RoleReport["checks"] };
/** A builder host's verdict: ready with its checks, or why not with the checks that ran. */
export type HostVerdict =
	| { ready: true; checks: RoleReport["checks"] }
	| { ready: false; reason: PrepareReason; checks: Partial<RoleReport["checks"]> };

export const section = (doc: Inspection["doc"], key: string): unknown => {
	const value = doc?.[key];
	return value === null ? undefined : value;
};
export const isThreadKey = (role: string): role is ThreadKey => (THREADS as readonly string[]).includes(role);

export function pinnedThread(conf: string, doc: Inspection["doc"], role: ThreadKey): string | undefined {
	const threads = section(doc, "threads");
	if (doc && Object.hasOwn(doc, "threads") && doc.threads === null) return undefined;
	if (isObject(threads) && Object.hasOwn(threads, role))
		return typeof threads[role] === "string" ? (threads[role] as string) : undefined;
	return legacyThread(conf, role);
}

export function failReport(
	report: RoleReport,
	reason: PrepareReason,
	patch: Partial<RoleReport["checks"]>,
): RoleReport {
	return { ...report, ready: false, reason, checks: { ...report.checks, ...patch } };
}

export function doneReport(report: RoleReport, v: Verdict): RoleReport {
	return { ...report, ready: v.ready, reason: v.reason, checks: { ...report.checks, ...v.checks } };
}
