/**
 * What the ask makes of the risk model (src/risk/): which questions are approvals and so must carry a declaration, which may never carry
 * one, and the recommendation a flagged one needs. The model itself (dimensions, level words, the flag rule, the checks) lives in src/risk/
 * and knows nothing of the queue; this file calls into it, never the other way round. The flag only adds escalation (questions.ts
 * `alwaysUrgent`, questions-wake.ts `ranked`): it never lowers urgency, never moves an item off the principal's queue, and never lets the
 * Steward decide.
 */
import {
	parseRisk,
	type Recommendation,
	RISK_SHAPE,
	type RiskDeclaration,
	requireRecommendation,
} from "../../risk/index.ts";

/** The tags that make a question an approval, which must carry a risk declaration. */
const APPROVAL_TAG = /^\s*(approval|release|deploy|review)\s*$/i;
const PR_URL = /https?:\/\/[^\s)>\]]+\/(?:pull|pulls|merge_requests)\/\d+/i;
const PR_TITLE = /\b(?:PR|pull request|MR|merge request)\s*#\d+/i;

// An environment is a ref only when it ends the ask or hands on to the next word ("deploy staging?", "deploy staging to production", "deploy
// production now"), never as an adjective: "the production budget", "a production-ready icon", "non-prod".
const ENV = String.raw`(?<![\w-])(?:staging|production|prod)(?![\w-])(?=\s*(?:[?.!,;:)]|$|(?:to|into|and|now|today|tonight|tomorrow|first|please|next|is|ready|be|get)\b))`;
// A PR or a ref: "PR 12", "pull request number 12", "#12", "owner/repo#12", "v0.7", main or master, an environment, a branch under a usual
// prefix, or a commit SHA.
const REF = [
	String.raw`(?:PR|pull request|MR|merge request)(?:\s+(?:number|no\.?))?\s*#?\d+`,
	String.raw`(?:[\w.-]+/[\w.-]+)?#\d+`,
	String.raw`v\d+(?:\.\d+)*`,
	"main|master",
	ENV,
	String.raw`(?:feat|feature|fix|chore|refactor|docs|release|hotfix|steward)/[\w./-]+`,
	String.raw`(?=[a-f]*\d)(?=\d*[a-f])[0-9a-f]{7,40}`,
].join("|");
// The verb then what it acts on, with only filler between: "approve the release of v0.7", never "release notes for v0.7".
const FILLER =
	"and|it|this|the|our|a|of|branch|tag|version|commit|release|deploy|deployment|merge|merging|releasing|deploying|into|to";
const ASKS_TO = new RegExp(
	String.raw`\b(?:merge|approve|release|deploy)\s+(?:(?:${FILLER})\s+)*(?:${REF})(?![\w/])`,
	"i",
);
// The other way round: "should #12 be merged", "is PR 12 ready to merge".
const ASKS_OF = new RegExp(
	String.raw`(?<![\w/])(?:${REF})\s+(?:(?:be|get)\s+(?:merged|approved|released|deployed)|(?:is\s+)?ready\s+(?:to|for)\s+(?:merge|release|deploy|approval))\b`,
	"i",
);

// A clause that only sets the scene ("After we merge PR #179, ..."): what follows its comma is the question, and what it names is background.
const SCENE =
	/^\s*(?:[-*•]\s+)?(?:after|before|once|when(?!\s+(?:should|can|could|do|does|did|will|would|shall|may|might|are|is)\b)|whenever|if|until|since|because|while|now that|given that|assuming)\b[^,]*,\s*/i;

const NAMES_REF = new RegExp(String.raw`(?<![\w/-])(?:${REF})(?![\w/-])`, "i");
const ASKS_IT = /\b(?:merge|approve|release|deploy)\b[^?]*\b(?:it|this|that|them)\b/i;

/**
 * What a sentence asks once its scene-setting clause is set aside. A clause that names the PR or ref stays when the question only says what to
 * do with "it": "Once PR #179 is green, should we merge it?".
 */
function question(s: string): string {
	const m = SCENE.exec(s);
	if (!m) return s;
	const rest = s.slice(m[0].length);
	return NAMES_REF.test(m[0]) && ASKS_IT.test(rest) ? s : rest;
}

/**
 * Pure: whether the title, or a question in the context (a sentence ending "?"), asks outright to merge, approve, release or deploy a PR
 * or ref. Statements in the context are background and never count, and neither does a scene-setting clause in front of the real question.
 */
function asksOutright(q: { title?: string | undefined; context?: string | undefined }): boolean {
	const plain = (s: string) => s.replace(/[`*"']/g, "");
	const questions = (q.context ?? "")
		.split(/\n|(?<=[.?!])(?<!\bno\.)\s+/i)
		.map(plain)
		.filter((s) => /\?[\s)\]]*$/.test(s));
	return [plain(q.title ?? ""), ...questions].map(question).some((s) => ASKS_TO.test(s) || ASKS_OF.test(s));
}

/**
 * Pure: whether a question is an approval and so needs a risk declaration: its tag is Approval, Release, Deploy or Review, it points at
 * a pull request (a PR address in its title, context, details or a link, or "PR #n" in its title, past any scene-setting clause), or it asks
 * outright (`asksOutright`).
 */
export function isApprovalAsk(q: {
	tag?: string | undefined;
	title?: string | undefined;
	context?: string | undefined;
	details?: string | undefined;
	evidence?: { url?: string | undefined }[] | undefined;
}): boolean {
	return APPROVAL_TAG.test(q.tag ?? "") || pointsAtPr(q) || asksOutright(q);
}

function pointsAtPr(q: Parameters<typeof isApprovalAsk>[0]): boolean {
	if (PR_TITLE.test(question((q.title ?? "").replace(/[`*"']/g, "")))) return true;
	return [q.title, q.context, q.details, ...(q.evidence ?? []).map((e) => e.url)].some(
		(s) => typeof s === "string" && PR_URL.test(s),
	);
}

/** Why a question counts as an approval, for the refusal: its tag, the pull request it points at, or what it asks. */
function approvalWhy(q: Parameters<typeof isApprovalAsk>[0]): string {
	if (APPROVAL_TAG.test(q.tag ?? "")) return `its tag is ${q.tag?.trim()}`;
	return pointsAtPr(q) ? "it points at a pull request" : "it asks to merge, approve, release or deploy";
}

/** The model's refusal, as the ask words it. */
function asAsk<T>(check: () => T): T {
	try {
		return check();
	} catch (e) {
		throw Error(`ask: ${(e as Error).message}`);
	}
}

/**
 * The risk declaration an ask carries, checked: required on an approval (`isApprovalAsk`), refused on an idea and on a secret (a secret
 * is entered in its thread, never approved, and its text never leaves that thread), optional on anything else. A missing, partial or
 * off-scale one is refused in words that name the fix.
 */
export function parseAskRisk(
	raw: unknown,
	q: Parameters<typeof isApprovalAsk>[0] & { kind: string; secret: boolean },
): RiskDeclaration | undefined {
	const given = raw !== undefined && raw !== null;
	if (q.kind === "idea" || q.kind === "review") {
		// Neither waits on anyone, so neither is an approval (a review is a look at work that already merged).
		const a = q.kind === "idea" ? "an idea" : "a review";
		if (given) throw Error(`ask: ${a} carries no "risk" declaration (that is for approvals); drop "risk"`);
		if (APPROVAL_TAG.test(q.tag ?? ""))
			throw Error(
				`ask: ${a} cannot be an approval (its tag is ${q.tag?.trim()}); drop the tag, or file it as a question with a "risk" declaration`,
			);
		return undefined;
	}
	if (q.secret) {
		if (given)
			throw Error(
				'ask: a secret carries no "risk" declaration (it is entered in its thread, not approved); drop "risk"',
			);
		return undefined;
	}
	if (given) return asAsk(() => parseRisk(raw));
	if (isApprovalAsk(q))
		throw Error(
			`ask: this is an approval (${approvalWhy(q)}), so it needs a "risk" declaration: ${RISK_SHAPE}. There is no overall score.`,
		);
	return undefined;
}

/**
 * The recommendation an ask carries, checked: required when the declaration crosses the flag rule (the principal's standing rule,
 * 2026-12-13), optional otherwise, refused on a secret (its text never leaves its thread).
 */
export function parseAskRecommendation(
	raw: unknown,
	q: { risk: RiskDeclaration | undefined; secret: boolean },
): Recommendation | undefined {
	if (q.secret) {
		if (raw !== undefined && raw !== null) throw Error('ask: a secret carries no "recommendation"; drop it');
		return undefined;
	}
	return asAsk(() => requireRecommendation(raw, q.risk));
}
