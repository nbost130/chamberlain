/** Full-authority HTTP routes for the cross-tick "already reported" ledger (`/api/reported/*`). */
import { CONF } from "../core/config/config.ts";
import {
	ackReported,
	checkReported,
	listReported,
	loadReportedPolicies,
	parseDurationMs,
	parseSubject,
	type ReportedCandidate,
	type ReportedPolicyConfig,
	recordReported,
} from "../core/ops/reported.ts";
import type { ItemMode } from "../core/store/store.ts";
import type { Ctx } from "./app-ctx.ts";
import { fail, json } from "./app-http.ts";
import type { Authority } from "./view-key.ts";

export function reportedGetRoute(ctx: Ctx, url: URL, authority: Authority): Response {
	if (authority !== "full") return fail(403, "refused: reported ledger requires full key authority");
	try {
		const source = url.searchParams.get("source") ?? undefined;
		const subjectRaw = url.searchParams.get("subject") ?? undefined;
		const sinceRaw = url.searchParams.get("since") ?? undefined;
		const includeResolved = url.searchParams.get("all") === "1" || url.searchParams.get("all") === "true";
		const items = listReported(ctx.d.store, {
			source,
			subject: subjectRaw ? parseSubject(subjectRaw) : undefined,
			sinceMs: sinceRaw ? parseDurationMs(sinceRaw) : undefined,
			includeResolved,
			now: ctx.d.now?.() ?? Date.now(),
		});
		return json({ items });
	} catch (e) {
		return fail(400, String((e as Error).message));
	}
}

function parseMode(raw: unknown): ItemMode | undefined {
	return raw === "live" || raw === "shadow" || raw === "silenced" ? raw : undefined;
}

function parsePolicy(raw: unknown): ReportedPolicyConfig | undefined {
	return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as ReportedPolicyConfig) : undefined;
}

function handleBatch(ctx: Ctx, action: "check" | "record", source: string, body: Record<string, unknown>): Response {
	if (!Array.isArray(body.candidates)) return fail(400, "reported: candidates array is required");
	const input = {
		source,
		candidates: body.candidates as ReportedCandidate[],
		mode: parseMode(body.mode),
		policy: parsePolicy(body.policy),
		policyFile: loadReportedPolicies(CONF),
		now: ctx.d.now?.() ?? Date.now(),
	};
	if (action === "check") return json(checkReported(ctx.d.store, input));
	return json(recordReported(ctx.d.store, { ...input, resolveAbsent: body.resolveAbsent === true }));
}

export function reportedPostRoute(ctx: Ctx, action: string, body: Record<string, unknown>): Response {
	try {
		const source = typeof body.source === "string" ? body.source : "";
		if (!source) return fail(400, "reported: source is required");
		if (action === "check" || action === "record") return handleBatch(ctx, action, source, body);
		if (action === "ack") {
			const key = typeof body.key === "string" ? body.key : "";
			if (!key) return fail(400, "reported ack: key is required");
			const note = typeof body.note === "string" ? body.note : undefined;
			const item = ackReported(ctx.d.store, { source, key, note, now: ctx.d.now?.() ?? Date.now() });
			return item ? json({ ok: true, item }) : fail(404, "no open reported item for that source and key");
		}
		return fail(404, "not found");
	} catch (e) {
		return fail(400, String((e as Error).message));
	}
}
