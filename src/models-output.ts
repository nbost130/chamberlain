/** Whitelist sanitization for `models status`, `doctor` and `catalog`. */
import type { Catalog } from "./adapters/t3/model-catalog.ts";
import type { PrepareReason } from "./core/delivery/preflight.ts";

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

export const safe = (v: unknown) =>
	typeof v === "string" && IDENT.test(v) && !CREDENTIAL.test(v) && !v.includes("@") ? v : "[redacted]";
export const oneOf = (v: unknown, allowed: readonly string[]) =>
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

export function projectCatalog(server: string, catalog: Catalog): SafeCatalog {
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
