// The decision queue page. No framework: one render per state change, events delegated from #app.
"use strict";

const KINDS = [
	{ kind: "only-you", label: "ONLY YOU CAN ANSWER", filter: "Only you", chip: "ONLY YOU" },
	{ kind: "product", label: "PRODUCT REVIEW", filter: "Product", chip: "PRODUCT REVIEW" },
	{ kind: "ruling", label: "SETS A RULING", filter: "Rulings", chip: "SETS A RULING" },
	{ kind: "idea", label: "IDEAS FROM LEADS", filter: "Ideas", chip: "IDEA" },
	// Work that already merged (the act-first PR review cards): nobody waits on it, so it has its own tab and is never counted as waiting.
	{ kind: "review", label: "REVIEWS OF MERGED WORK", filter: "Reviews", chip: "REVIEW" },
];
const DEFAULT_TAG = { "only-you": "Only you", product: "Review", ruling: "Ruling", idea: "Idea", review: "Merged" };
const S = {
	route: "queue", items: [], ideas: [], reviews: [], inForce: 0, unconfirmed: 0, testMode: false, filter: "all", sideTab: false, sel: 0,
	pick: {}, note: {}, save: {}, wording: {}, scope: {}, editing: {}, busy: false, total: 0, done: 0,
	// Items put off until later (the Snoozed section, collapsed until opened), and which item has its snooze choices open.
	snoozed: [], snoozedOpen: false, panel: {},
	// Cards waiting in other threads, and the answer in progress on each: its pick, and the server's confirmation once one is asked for.
	cards: [], cpick: {}, carm: {}, cbusy: {},
	rulings: [], rfilter: "all", rsel: 0, rwording: {}, rscope: {}, rfeedback: {}, rfeedbackOpen: {},
	// The phone's item screen (#246): the More sheet, the note and the Steward-health line opened by hand, and the answer tapped in the dock and
	// held for UNDO_MS before it is sent ({ id, choice, label, thread, at, timer }).
	sheet: false, noteOpen: {}, healthOpen: false, pending: undefined,
	// Held answers already sent and not yet replied to (#257), by item id: their items stay out of every list until the reply.
	sending: {},
	// The Reviews tab's repository groups folded shut (#261), by repo ("" is the Other group).
	rclosed: {},
};
const app = document.getElementById("app");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// Keep this grammar in step with inline.js. A span consumes its contents as literal text.
const inlineMarkers = /(?<!\*)\*\*(?!\*)([^\r\n]*?)(?<!\*)\*\*(?!\*)|(?<!\x60)\x60(?!\x60)([^\x60\r\n]+)\x60(?!\x60)/g;
const inlineHtml = (text) => esc(text).replace(inlineMarkers, (raw, bold, code) =>
	bold?.trim() ? `<strong>${bold}</strong>` : code?.trim() ? `<code>${code}</code>` : raw);
const plainLabel = (text) => text.replace(inlineMarkers, (raw, bold, code) => bold?.trim() || code?.trim() ? bold ?? code : raw);
const ago = (iso) => {
	const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
	return m < 60 ? `${m}m` : m < 48 * 60 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
};
const agoLong = (iso) => { const a = ago(iso); return `asked ${a.replace(/m$/, " min").replace(/h$/, " h").replace(/d$/, " days")} ago`; };
const ICON = {
	list: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16"></path><path d="M4 12h10"></path><path d="M4 18h6"></path></svg>',
	back: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"></path></svg>',
	chev: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18l6-6-6-6"></path></svg>',
	warn: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M12 8v5"></path><path d="M12 16h.01"></path></svg>',
	more: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"></circle><circle cx="12" cy="12" r="1.8"></circle><circle cx="19" cy="12" r="1.8"></circle></svg>',
	theme: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="8.5"></circle><path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor"></path></svg>',
};

// ---- theme (#246) ----
// Deepfield or Tokyo Night, saved on this device. theme.js applies the saved one before the first paint; keep THEMES in step with it.
const THEMES = { deepfield: { label: "Deepfield", color: "#020509" }, tokyo: { label: "Tokyo Night", color: "#16161e" } };
const root = document.documentElement;
const themeNow = () => (Object.hasOwn(THEMES, root?.dataset?.theme ?? "") ? root.dataset.theme : "deepfield");
const otherTheme = () => (themeNow() === "deepfield" ? "tokyo" : "deepfield");
function toggleTheme() {
	const next = otherTheme();
	if (root?.dataset) root.dataset.theme = next;
	document.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEMES[next].color);
	try { window.localStorage?.setItem("decisions-theme", next); } catch { /* storage blocked: the switch lasts this visit */ }
	render();
}
const themeBtn = () => `<button type="button" class="theme-btn" data-act="theme" aria-label="Theme: ${THEMES[themeNow()].label}. Switch to ${THEMES[otherTheme()].label}" title="Switch to ${THEMES[otherTheme()].label}">${ICON.theme}</button>`;

async function api(path, body, keepalive) {
	const r = await fetch(path, body === undefined ? { headers: { accept: "application/json" } } : { method: "POST", keepalive: Boolean(keepalive), headers: { "content-type": "application/json", "x-decision-queue": "1" }, body: JSON.stringify(body) });
	// No key, or one that was rotated: the page shell is gated too, so a reload shows the "needs its link" page instead of a half-working one.
	if (r.status === 401) { location.reload(); throw new Error("this page needs its link"); }
	let j;
	try { j = await r.json(); } catch (e) { throw new Error(r.ok ? `unreadable reply: ${e.message}` : `HTTP ${r.status}`); }
	if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
	return j;
}
let toastTimer;
function toast(msg, err) {
	const t = document.getElementById("toast");
	t.textContent = msg; t.className = err ? "toast err" : "toast"; t.hidden = false;
	clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 4000);
}

// ---- routing ----
function parseRoute() {
	const p = location.pathname;
	if (p === "/rulings") return { route: "rulings" };
	const m = p.match(/^\/item\/(Q-[a-z0-9]+)$/);
	return m ? { route: "item", id: m[1] } : { route: "queue" };
}
// `/rulings#R12` (the Decisions view's "Review and confirm") opens with that ruling selected. The address then drops it, so a later reload keeps the
// ruling selected by hand.
function openLinkedRuling() {
	const id = /^#(R\d+)$/.exec(location.hash ?? "")?.[1];
	if (!id) return;
	const r = S.rulings.find((x) => x.id === id);
	if (r) { S.rfilter = r.status === "proposed" ? "proposed" : r.status === "retired" ? "retired" : "all"; reselect(id); }
	history.replaceState({}, "", "/rulings");
}
// The phone breakpoint (matches @media (max-width: 760px) in app.css).
const phoneMq = typeof matchMedia === "function" ? matchMedia("(max-width: 760px)") : null;
const isPhone = () => Boolean(phoneMq?.matches);
// Navigation counter and what is in flight: Back waits for every action's and every sent answer's reply before reading the new address, and
// bumping `navSeq` keeps a completing answer, settle or snooze from replacing the route the person moved to (#246). Each flight is a promise
// that settles (never rejects) on its reply.
let navSeq = 0;
const flights = new Set();
const inflight = () => flights.size > 0;
const landed = () => Promise.all([...flights]);
function fly() {
	let done;
	const p = new Promise((r) => (done = r));
	flights.add(p);
	return () => { if (flights.delete(p)) done(); };
}
function go(path, replace) { navSeq++; S.sheet = false; S.dockOpen = false; (replace ? history.replaceState : history.pushState).call(history, {}, "", path); load(); }
// The browser's Back leaves the item flow, as the page's own Back does: an answer held in the dock is sent first, and an action in flight is
// waited for before the page reads the address it went back to (#246).
window.addEventListener("popstate", () => {
	const nav = ++navSeq;
	S.sheet = false; S.dockOpen = false;
	sendPendingOnLeave();
	if (inflight()) landed().then(() => { if (nav === navSeq) load(); });
	else load();
});
// Shows item `id` in its own list (Waiting, Ideas or Reviews), widening the filter if it hides it. `shown` is false when no list has it.
function selectItem(id) {
	const item = [...S.items, ...S.ideas, ...S.reviews, ...S.snoozed].find((i) => i.id === id);
	if (item) {
		S.sideTab = item.kind === "idea" ? "ideas" : item.kind === "review" ? "reviews" : false;
		if (!S.sideTab && item.kind !== S.filter) S.filter = "all";
	}
	const k = visible().findIndex((i) => i.id === id);
	if (k >= 0) S.sel = k;
	return { shown: k >= 0, item };
}

// `opts.keep` (a reload nobody asked for: the page came back into view, a snooze ran out) keeps the selected item or ruling by its id, not its
// place, and puts the cursor back in the field being typed in. popstate passes its event here, which has no `keep`.
// Reads can overlap (Back during an answer's reload): only the newest one is drawn, so an older reply never puts an answered item back.
let loadSeq = 0;
async function load(opts) {
	const r = parseRoute();
	const keep = opts?.keep ? selectedId() : undefined;
	const seq = ++loadSeq;
	try {
		if (r.route === "rulings") {
			const j = await api("/api/rulings");
			if (seq !== loadSeq) return;
			S.rulings = j.rulings; S.route = "rulings";
			openLinkedRuling();
		} else {
			const j = await api("/api/queue");
			if (seq !== loadSeq) return;
			S.health = j.health; S.overhead = j.overhead;
			Object.assign(S, { items: j.items, ideas: j.ideas || [], reviews: j.reviews || [], snoozed: j.snoozed || [], cards: j.cards || [], inForce: j.inForce, unconfirmed: j.unconfirmed, testMode: j.testMode });
			scheduleReturn();
			if (!S.total || S.items.length > S.total - S.done) { S.total = S.items.length + S.done; }
			S.route = r.route;
			if (r.id) {
				const { shown, item } = selectItem(r.id);
				if (!shown) { S.route = "queue"; history.replaceState({}, "", "/"); if (item?.snooze?.active) S.snoozedOpen = true; }
			}
			S.sel = Math.min(S.sel, Math.max(0, visible().length - 1));
		}
	} catch (e) { if (seq !== loadSeq) return; toast(`Could not load: ${e.message}`, true); }
	if (keep) reselect(keep);
	const typed = opts?.keep ? typingNow() : undefined;
	render();
	if (typed) retype(typed);
}

// ---- staying current ----
// The page reads the queue again when it comes back into view (a phone's home-screen app resumed hours later, a tab brought forward, a page
// restored from the back-forward cache) and when an answer is refused with 409 (settled elsewhere). No timer: each read redraws the whole page,
// which would close an open Details, reset a scrolled list and stop a playing demo video under someone looking at it.
const selectedId = () => (S.route === "rulings" ? rvisible()[S.rsel]?.id : current()?.id);
function reselect(id) {
	if (S.route === "rulings") { const k = rvisible().findIndex((x) => x.id === id); if (k >= 0) S.rsel = k; return; }
	const k = visible().findIndex((i) => i.id === id);
	if (k >= 0) S.sel = k;
}
// The text field being typed in, if any: which one, for which item, its text and where the cursor is. The text itself is also in S (note,
// wording, rwording), so a redraw writes it back; only the custom snooze time lives in the field alone.
function typingNow() {
	const el = document.activeElement;
	if (!el || !(el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && el.type !== "radio" && el.type !== "checkbox"))) return undefined;
	const sel = el.id ? `#${el.id}` : undefined;
	return sel && { sel, owner: selectedId(), value: el.value, start: el.selectionStart, end: el.selectionEnd, scroll: el.scrollTop };
}
function retype(t) {
	if (selectedId() !== t.owner) return; // the item it was typed for is no longer the one shown
	const el = app.querySelector(t.sel);
	if (!el) return;
	if (el.value !== t.value) el.value = t.value;
	el.focus();
	try { el.setSelectionRange(t.start, t.end); } catch { /* a date-time field has no text cursor */ }
	el.scrollTop = t.scroll;
}
let refreshing = false;
async function refresh() {
	if (busy() || refreshing) return; // an action in flight reads the queue itself when it is done
	refreshing = true;
	try { await load({ keep: true }); } finally { refreshing = false; }
}
// Going hidden reads nothing, but sends an answer held in the phone's dock (sendPendingOnLeave): leaving is not an undo.
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") refresh(); else if (document.visibilityState === "hidden") sendPendingOnLeave(); });
window.addEventListener("pageshow", (ev) => { if (ev.persisted) refresh(); });
// A refused action: a 409 means the item or card was settled elsewhere, so read the queue again and it leaves the page; otherwise redraw.
const conflict = (err) => err?.status === 409;
function failed(err) {
	toast(err.message, true);
	if (conflict(err)) load(); else render();
}

// ---- queue ----
// A snoozed item comes back by itself at its time (the server reads the clock), so reload then: the page never sits on a stale "Snoozed" list.
let returnTimer;
function scheduleReturn() {
	clearTimeout(returnTimer);
	const next = S.snoozed.map((i) => Date.parse(i.snooze?.until)).filter(Number.isFinite).sort((a, b) => a - b)[0];
	if (next !== undefined) returnTimer = setTimeout(refresh, Math.min(Math.max(next - Date.now() + 1000, 1000), 2147483000));
}
// An approval, a secret and a card pointer are always urgent, whatever their `urgent` field says (questions.ts alwaysUrgent).
// A flagged risk declaration (the server's riskView, src/core/items/risk.ts) is always urgent too: the flag only ever adds urgency.
const urgentOf = (i) => i.urgent !== false || i.secret === true || Boolean(i.cardRequest) || /^\s*(approval|secret)\s*$/i.test(i.tag || "") || Boolean(i.riskView?.flagged);
// An answer held in the page, or sent and not yet replied to (#257), has left the lists: its item comes back only on Undo, or with a refusal.
const away = (i) => i.id === S.pending?.id || Boolean(S.sending[i.id]);
const listed = (i) => !away(i);
// The Reviews tab groups its reviews by repository (#261): alphabetically, those with none last as Other, each group in the server's order.
// visible() lists them in that order, so J and K, the row numbers and the phone's next item all follow the groups. The group is keyed by the
// name in lower case, so one repository spelled two ways is one group, shown as its first review spells it (Sol, #261).
const repoOf = (i) => (typeof i.repo === "string" ? i.repo.toLowerCase() : "");
function repoGroups(list) {
	const by = new Map();
	for (const i of list) { const r = repoOf(i); if (!by.has(r)) by.set(r, []); by.get(r).push(i); }
	return [...by.entries()].sort(([a], [b]) => Number(a === "") - Number(b === "") || a.localeCompare(b));
}
// Something is in flight: an action (S.busy, set and cleared by the action) or a held answer's send (S.sending, by item id). Either holds every
// control and the page's own reads; neither one's reply clears the other.
const busy = () => S.busy || Object.keys(S.sending).length > 0;
// A review in a folded group is out of sight: J and K, the phone's next item, Not now and the settle step pass over it (Sol, #261).
const folded = (i) => S.sideTab === "reviews" && Boolean(S.rclosed[repoOf(i)]);
// The place of the first item in sight from `from`, stepping by `step`; `wrap` goes round the end. -1 when there is none.
function shownFrom(from, step, wrap) {
	const v = visible(), n = v.length;
	for (let k = 0; k < n; k++) {
		const j = wrap ? (((from + step * k) % n) + n) % n : from + step * k;
		if (j < 0 || j >= n) return -1;
		if (!folded(v[j])) return j;
	}
	return -1;
}
// The selected item if it is in sight, else the next one in sight after it (round the end); undefined when every one is folded.
const shownCurrent = () => visible()[shownFrom(S.sel, 1, true)];
// After a reload, selects the item in sight at or after the selected place, and draws it on desktop (the phone moves to it); returns it.
function moveToShown(onItem) {
	const next = shownCurrent();
	if (next && next.id !== current()?.id) { reselect(next.id); if (!onItem) render(); }
	return next;
}
const visible = () => {
	if (S.sideTab === "reviews") return repoGroups(S.reviews.filter(listed)).flatMap(([, rows]) => rows);
	if (S.sideTab) return S[S.sideTab].filter(listed);
	const f = (S.filter === "all" ? S.items : S.items.filter((i) => i.kind === S.filter)).filter(listed);
	// Urgent first, grouped in kind order, then the non-urgent ones (urgent: false) in kind order; the server ranks within each kind.
	const byKind = (list) => KINDS.flatMap((k) => list.filter((i) => i.kind === k.kind));
	return [...byKind(f.filter(urgentOf)), ...byKind(f.filter((i) => !urgentOf(i)))];
};
const current = () => visible()[S.sel];
const defaultPick = (i) => (S.pick[i.id] ?? i.recommended ?? 0);
const shortLabel = (l) => (l.match(/^([A-Z0-9]{1,2})\s*[·:.)-]/)?.[1] ?? (l.length > 22 ? "" : l));
const evidenceCount = (i) => {
	const ev = i.evidence || [];
	const shots = ev.filter((e) => e.type === "image").length, vids = ev.filter((e) => e.type === "video").length;
	return [shots ? `${shots} shot${shots > 1 ? "s" : ""}` : "", vids ? `${vids} demo${vids > 1 ? "s" : ""}` : ""].filter(Boolean).join(", ");
};
const evUrl = (i, e) => `/evidence/${encodeURIComponent(i.id)}/${encodeURIComponent(e.path)}`;

function header() {
	const waiting = S.items.filter(listed);
	const n = waiting.length;
	const count = (k) => waiting.filter((i) => i.kind === k).length;
	const batch = visible().filter((i) => i.batchable).length;
	const mins = Math.max(1, Math.round(n * 0.7));
	return `<header class="top">
		<div class="brand">${ICON.list}<b>Decisions</b><span class="pill">${n} waiting</span><span class="sub">${n ? `about ${mins} min to clear` : "nothing waiting"}</span>
			${healthDot()}${themeBtn()}<a class="rulings-link" href="/rulings" data-nav="/rulings">Rulings <span class="n">${S.inForce}</span></a></div>
		<nav class="filters" aria-label="Decision lists">
			<button type="button" data-list="waiting" aria-pressed="${!S.sideTab}">Waiting ${n}</button>
			<button type="button" data-list="ideas" aria-pressed="${S.sideTab === "ideas"}">Ideas ${S.ideas.filter(listed).length}</button>
			<button type="button" data-list="reviews" aria-pressed="${S.sideTab === "reviews"}">Reviews ${S.reviews.filter(listed).length}</button>
		</nav>
		${S.sideTab ? "" : `<nav class="filters" aria-label="Filter">
			<button type="button" data-filter="all" aria-pressed="${S.filter === "all"}">All ${n}</button>
			${KINDS.filter((k) => k.kind !== "idea" && k.kind !== "review").map((k) => `<button type="button" data-filter="${k.kind}" aria-pressed="${S.filter === k.kind}">${k.filter} ${count(k.kind)}</button>`).join("")}
		</nav>`}
		<div class="actions">
			<button type="button" class="btn-primary" data-act="accept-all" ${batch ? "" : "disabled"}>Accept ${batch} recommendation${batch === 1 ? "" : "s"} <span class="k">Shift Enter</span></button>
		</div>
	</header>${S.testMode ? '<div class="testbar">TEST MODE: fixture data. No wake is sent and no question card is touched.</div>' : ""}`;
}

function listHtml() {
	const v = visible();
	if (!v.length) return `<section class="list" aria-label="Queue"><div class="empty">${S.sideTab === "ideas" ? "No ideas waiting." : S.sideTab === "reviews" ? "No reviews open." : "Nothing waiting on you.<br>New questions from the Steward land here."}</div>${snoozedHtml()}</section>`;
	// A row's number is its place in visible(), so a folded review group above it does not renumber it.
	const rowHtml = (i) => {
		const idx = v.indexOf(i);
		const tag = i.tag || DEFAULT_TAG[i.kind];
		const img = (i.evidence || []).find((e) => e.type === "image");
		const tagClass = tag.toLowerCase() === "deploy" ? "t-deploy" : tag.toLowerCase() === "secret" || i.secret ? "t-secret" : `c-${i.kind}`;
		return `<a class="row" href="/item/${esc(i.id)}" data-sel="${idx}" aria-current="${idx === S.sel}">
			<span class="num">${idx + 1}</span>
			${img ? `<img class="thumb" alt="" src="${esc(evUrl(i, img))}">` : ""}
			<span class="body"><span class="title">${esc(i.title)}</span>
			<span class="meta">${riskChipHtml(i)}<span class="${tagClass}">${esc(tag)}</span><span>${esc(i.thread)}</span>${evidenceCount(i) ? `<span>${esc(evidenceCount(i))}</span>` : ""}${i.blocks ? `<span>${esc(i.blocks)}</span>` : i.kind === "idea" ? "<span>no deadline</span>" : ""}<span>${ago(i.createdAt)}</span>${!urgentOf(i) ? '<span class="later">not urgent</span>' : ""}${i.notNowAt ? '<span class="later">not now</span>' : ""}</span></span>
			<span class="chev">${ICON.chev}</span></a>`;
	};
	// The urgent groups first, then the same kinds again under NOT URGENT: a question that can wait never sits among the urgent ones.
	const groups = (urgent) => KINDS.map((k) => {
		const rows = v.filter((i) => i.kind === k.kind && urgentOf(i) === urgent);
		if (!rows.length) return "";
		return `<div class="group c-${k.kind}"><span class="dot"></span>${urgent ? "" : "NOT URGENT · "}${k.label}</div>` + rows.map(rowHtml).join("");
	}).join("");
	const body = S.sideTab === "reviews" ? reviewGroupsHtml(v, rowHtml) : groups(true) + groups(false);
	return `<section class="list" aria-label="Queue">${body}${snoozedHtml()}</section>`;
}
// One group per repository on the Reviews tab: its heading folds it (the count stays), and its Accept takes that group's batchable reviews
// through the same review as Accept all.
function reviewGroupsHtml(v, rowHtml) {
	return repoGroups(v).map(([repo, rows]) => {
		const open = !S.rclosed[repo], name = repo ? rows[0].repo : "Other", n = rows.filter((i) => i.batchable).length;
		const accept = n ? `<button type="button" class="mini rg-accept" data-act="rgroup-accept" data-repo="${esc(repo)}" aria-label="Accept ${n} review${n === 1 ? "" : "s"} in ${esc(name)}" ${busy() ? "disabled" : ""}>Accept ${n}</button>` : "";
		const head = `<div class="group rg-head c-review"><button type="button" class="rg-toggle" data-act="rgroup-toggle" data-repo="${esc(repo)}" aria-expanded="${open}"><span class="caret" aria-hidden="true">${open ? "▾" : "▸"}</span><span class="rg-name">${esc(name)}</span><span class="rg-count">${rows.length}</span></button>${accept}</div>`;
		return `<div class="rgroup">${head}${open ? rows.map(rowHtml).join("") : ""}</div>`;
	}).join("");
}

// ---- snooze, direction, dismiss ----
// Snooze offers what T3's thread snooze does: 1 hour, later today, tomorrow morning, next week, and a time of your own. The choices are worked
// out here, in this browser's time zone, and the server is sent an absolute time. Later today is 18:00, or 3 hours on when 18:00 is under an hour
// away, and is left out when that would be tomorrow. Tomorrow morning and next week (the coming Monday) are 09:00.
function snoozeChoices(now) {
	const at = (days, hour) => { const d = new Date(now.getTime()); d.setDate(d.getDate() + days); d.setHours(hour, 0, 0, 0); return d; };
	const evening = at(0, 18);
	const later = evening.getTime() - now.getTime() >= 3600_000 ? evening : new Date(now.getTime() + 3 * 3600_000);
	return [
		{ id: "hour", label: "1 hour", at: new Date(now.getTime() + 3600_000) },
		...(later.getDate() === now.getDate() ? [{ id: "later", label: "Later today", at: later }] : []),
		{ id: "tomorrow", label: "Tomorrow morning", at: at(1, 9) },
		{ id: "week", label: "Next week", at: at((8 - now.getDay()) % 7 || 7, 9) },
	];
}
const when = (iso) => {
	const d = new Date(iso), now = new Date();
	const soon = d.getTime() - now.getTime() < 6 * 86400_000;
	return d.toLocaleString([], soon ? { weekday: "short", hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
};
// One row of buttons along an item's bottom edge, wrapping only when the width runs out: first `lead` (the Answer button, a little bigger, and Not
// now), then the little ones in this order: Open thread, Snooze, Direction, Dismiss. Every kind gets Dismiss (Nathan, 2026-11-15 #68). A secret and a
// card pointer are answered in their own thread, so they get Not now, the thread link, Snooze and Dismiss, and never Direction. A phone draws its
// own dock and More sheet instead (dockHtml, sheetHtml; Nathan, 2026-12-27 #246, superseding the 2026-11-15 "same row on a phone" ruling).
const NOT_NOW_BTN = '<button type="button" class="btn-ghost lead" data-act="not-now">Not now <span class="kbd">H</span></button>';
// The snooze choices, under whichever control opened them: the row's Snooze, or the phone sheet's. Only one is drawn, so #snooze-custom is unique.
const snoozePanelHtml = () => `<div class="snooze-panel" role="group" aria-label="Snooze until">
	${snoozeChoices(new Date()).map((c) => `<button type="button" class="mini" data-snooze="${c.id}" title="${esc(when(c.at.toISOString()))}">${c.label}</button>`).join("")}
	<label class="custom">Custom <input type="datetime-local" id="snooze-custom" aria-label="Snooze until a time of your own"></label><button type="button" class="mini" data-act="snooze-custom">Set</button></div>`;
function actionsHtml(i, settles, lead = "") {
	const link = threadHref(i) ? `<a class="mini" href="${esc(threadHref(i))}">Open thread</a>` : "";
	const open = S.panel[i.id] === "snooze";
	const choices = open && !sheetOpen() ? snoozePanelHtml() : "";
	const direction = settles ? `<button type="button" class="mini" data-act="direction" title="Send your note to the Steward with no option chosen">Direction</button>` : "";
	const dismiss = `<button type="button" class="mini" data-act="dismiss" title="Already handled, or no longer needed">Dismiss</button>`;
	return `<div class="item-actions" role="group" aria-label="Ways to handle this">${lead}${link}<button type="button" class="mini" data-act="snooze-panel" aria-expanded="${open}" title="Put it off until later; it returns on its own">Snooze</button>${direction}${dismiss}</div>${choices}`;
}

// ---- the phone's dock and More sheet (#246, #257) ----
// On a phone the answers dock at the bottom of the item screen, a bottom sheet with a grabber: it opens on the recommended choice alone, and the
// grabber, a swipe up or "N more" shows every choice (a swipe down folds it again). A tap answers and moves straight on to the next item; the
// answer is held UNDO_MS in the page behind the top toast's Undo before it is sent (tapAnswer). Desktop never draws the dock (app.css).
const UNDO_MS = 5000;
const recOf = (i) => (Number.isInteger(i.recommended) && i.options[i.recommended] ? i.recommended : undefined);
// Folded only when there is a recommendation to fold to and something else to hide; S.dockOpen is the id of the item opened, as S.sheet is.
const dockFolded = (i) => recOf(i) !== undefined && i.options.length > 1 && S.dockOpen !== i.id;
function dockHtml(i, answerable) {
	const hold = busy();
	const link = threadHref(i) ? `<a class="dsub" href="${esc(threadHref(i))}">Open thread</a>` : "";
	const subs = `<div class="dock-subs">${answerable ? `<button type="button" class="dsub" data-act="note-open" ${hold ? "disabled" : ""}>Note</button>` : link}<button type="button" class="dsub" data-act="not-now" ${hold ? "disabled" : ""}>Not now</button><button type="button" class="dsub" data-act="more" aria-haspopup="dialog" aria-expanded="${S.sheet === i.id && isPhone()}" ${hold ? "disabled" : ""}>More…</button></div>`;
	if (!answerable) return `<div class="dock" role="group" aria-label="Ways to handle this">${subs}</div>`;
	const on = Boolean(S.save[i.id]);
	const folded = dockFolded(i), n = i.options.length, foldable = recOf(i) !== undefined && n > 1;
	const grab = foldable ? `<button type="button" class="grab" data-act="dock-toggle" aria-expanded="${!folded}" aria-label="${folded ? `Show all ${n} choices` : "Show only the recommended choice"}"><span aria-hidden="true"></span></button>` : "";
	const more = folded ? `<button type="button" class="more-choices" data-act="dock-toggle" aria-expanded="false">${n - 1} more choice${n === 2 ? "" : "s"} <span aria-hidden="true">▴</span></button>` : "";
	const head = `<div class="dock-h"><span class="lbl">Tap to answer</span><button type="button" class="rswitch" role="switch" aria-checked="${on}" data-act="rule-toggle" ${hold ? "disabled" : ""}><span class="sw" aria-hidden="true"></span>Save as a ruling</button></div>`;
	const taps = i.options.map((o, k) => (folded && k !== i.recommended ? "" : `<button type="button" class="tap${k === i.recommended ? " rec-tap" : ""}" data-tap="${k}" ${hold ? "disabled" : ""}>
		<span class="lbl2">${inlineHtml(o.label)}${k === i.recommended ? '<span class="rec">RECOMMENDED</span>' : ""}</span>${o.detail ? `<span class="det">${inlineHtml(o.detail)}</span>` : ""}</button>`)).join("");
	return `<div class="dock${foldable && !folded ? " open" : ""}" role="group" aria-label="Answer">${grab}${head}${taps}${more}${subs}</div>`;
}
// The held answer's toast, at the top of the screen: the whole toast is its Undo.
function heldToastHtml() {
	const p = S.pending;
	if (!p) return "";
	return `<button type="button" class="held" data-act="undo" aria-label="Sent “${esc(p.label)}” to ${esc(p.thread)}. Undo"><span class="held-t">Sent “${esc(p.label)}”<small>${esc(p.thread)}</small></span><span class="held-u">Undo</span><i class="undo-bar"></i></button>`;
}
// More: the ways to handle an item that are not an answer. Snooze opens its choices in place; the rest act at once and close the sheet.
// S.sheet is the id of the item it was opened on: it never shows over another one, and only exists at phone width (<= 760 px).
const sheetOpen = () => Boolean(S.sheet) && S.sheet === current()?.id && isPhone();
function sheetHtml(i, answerable) {
	if (S.sheet !== i.id || !isPhone()) return "";
	const open = S.panel[i.id] === "snooze";
	return `<div class="sheet-back" data-act="sheet-close"><section class="sheet" role="dialog" aria-modal="true" aria-label="More ways to handle this">
		<span class="lbl">More ways to handle this</span>
		<button type="button" class="srow-btn" data-act="snooze-panel" aria-expanded="${open}">Snooze <small>${open ? "▴" : "▾"}</small></button>${open ? snoozePanelHtml() : ""}
		${answerable ? '<button type="button" class="srow-btn" data-act="direction">Direction <small>your note, no option chosen</small></button>' : ""}
		${threadHref(i) ? `<a class="srow-btn" href="${esc(threadHref(i))}">Open thread in T3</a>` : ""}
		<button type="button" class="srow-btn red" data-act="dismiss">Dismiss <small>already handled</small></button>
	</section></div>`;
}
// The note: the phone draws it only once asked (app.css .note-open), so it is opened before it takes the cursor.
function openNote() {
	const i = current();
	if (!i) return;
	if (!S.noteOpen[i.id]) { S.noteOpen[i.id] = true; render(); }
	document.getElementById("note")?.focus();
}
// A tap holds the answer and shows the next item at once (the held item leaves the list, so the same place holds the next one). An answer
// already held for another item is sent first: one is held at a time.
// What is sent is fixed at the tap: the request body (choice, note, ruling) and the list it counts in. A later read can move the item (snoozed
// in another session) and the answer still goes as tapped; the server decides whether it still stands.
function tapAnswer(k) {
	const i = current();
	if (!i || i.secret || i.cardRequest || busy() || !i.options[k]) return;
	if (S.pending) sendPending();
	S.pick[i.id] = k;
	S.pending = { id: i.id, body: answerBody(i, k), waiting: isWaiting(i), label: plainLabel(i.options[k].label), thread: i.thread, at: Date.now() };
	S.pending.timer = setTimeout(sendPending, UNDO_MS);
	S.sheet = false; S.dockOpen = false;
	if (!current() && visible().length) S.sel = 0; // the last one in order: on to the first still waiting
	const next = shownCurrent();
	if (next) reselect(next.id);
	if (next) history.replaceState({}, "", `/item/${next.id}`);
	else { S.route = "queue"; S.sel = 0; history.replaceState({}, "", "/"); }
	render();
	focusShown();
}
// Focus follows the screen when a tap changes it under the finger: to the item now shown, or to the toast when nothing is left waiting.
function focusShown() {
	app.querySelector(S.route === "item" && current() ? ".detail h1" : ".held")?.focus?.({ preventScroll: true });
}
// Undo: nothing is sent, and the item is back on screen at once, with its choices as they were. It is drawn before the read, so a tap landing
// in the meantime answers the item on screen, never the one the old screen showed.
function undoPending() {
	const p = S.pending;
	if (!p) return;
	clearTimeout(p.timer);
	S.pending = undefined;
	if (!selectItem(p.id).shown) { go("/", true); return; }
	S.route = "item"; S.sheet = false; S.dockOpen = false;
	history.replaceState({}, "", `/item/${p.id}`);
	render();
	focusShown();
	load({ keep: true });
}
// The hold ran out, another answer was tapped, or the page is leaving: send it now, with keepalive so it outlives a page being left. Until its
// reply the item stays out of the lists (S.sending), and busy() holds every control and the page's own reads; with two in flight, both hold
// until the last reply. A send never touches S.busy, which is the other actions' own: its reply cannot unlock the page under an action (an
// Accept all, an answer) still in flight. Progress counts only an answer the server recorded, in the list the item was in. A refusal is
// toasted and the item is back in its list to answer again, with the item on screen kept by its id.
async function sendPending() {
	const p = S.pending;
	if (!p) return;
	clearTimeout(p.timer);
	S.pending = undefined;
	S.sending[p.id] = true;
	const land = fly();
	render();
	let err;
	try {
		await api(`/api/items/${encodeURIComponent(p.id)}/answer`, p.body, true);
		if (p.waiting) S.done++;
	} catch (e) { err = e; }
	const shown = selectedId();
	delete S.sending[p.id];
	land();
	if (shown) reselect(shown);
	if (err) toast(err.message, true);
	// The last reply reads the queue again, unless an action is in flight: it reads the queue itself when it is done.
	if (busy()) render(); else await load({ keep: true });
}
// Leaving is not an undo: going hidden, the page closing, and either Back send a held answer at once.
const sendPendingOnLeave = () => { if (S.pending) sendPending(); };
// The page going hidden (another app, a locked phone) sends it the same way: the "staying current" listener below calls this.
window.addEventListener("pagehide", sendPendingOnLeave);
const healthGood = () => /^(ok|healthy)$/i.test(S.health?.verdict ?? "");
const healthDot = () => `<button type="button" class="mhealth ${S.health ? (healthGood() ? "s-ok" : "s-warn") : ""}" data-act="health" aria-expanded="${S.healthOpen}" aria-label="Steward health: ${esc(S.health?.verdict ?? "awaiting first measurement")}"><span class="dot"></span>${esc(S.health?.verdict ?? "–")}</button>`;
function snoozedHtml() {
	const sideKind = S.sideTab === "ideas" ? "idea" : S.sideTab === "reviews" ? "review" : undefined;
	const snoozed = S.snoozed.filter((i) => (sideKind ? i.kind === sideKind : i.kind !== "idea" && i.kind !== "review"));
	if (!snoozed.length) return "";
	const row = (i) => `<div class="srow" data-snoozed="${esc(i.id)}"><span class="body"><span class="title">${esc(i.title)}</span><span class="meta"><span>${esc(i.thread)}</span><span>returns ${esc(when(i.snooze.until))}</span></span></span>
		<span class="sact">${threadHref(i) ? `<a class="mini" href="${esc(threadHref(i))}">Open thread</a>` : ""}<button type="button" class="mini" data-act="unsnooze" data-id="${esc(i.id)}">Un-snooze</button></span></div>`;
	return `<div class="snoozed"><button type="button" class="group snoozed-head" data-act="toggle-snoozed" aria-expanded="${S.snoozedOpen}"><span class="dot"></span>SNOOZED · ${snoozed.length}<span class="caret" aria-hidden="true">${S.snoozedOpen ? "▾" : "▸"}</span></button>${S.snoozedOpen ? snoozed.map(row).join("") : ""}</div>`;
}

function evidenceHtml(i) {
	const ev = i.evidence || [];
	if (!ev.length) return "";
	const vids = ev.filter((e) => e.type === "video"), imgs = ev.filter((e) => e.type === "image"), links = ev.filter((e) => e.type === "link");
	return `<div class="evidence">
		${vids.map((e) => `<figure class="wide"><video controls preload="metadata" src="${esc(evUrl(i, e))}"></video>${e.caption ? `<figcaption>${esc(e.caption)}</figcaption>` : ""}</figure>`).join("")}
		${imgs.map((e) => `<figure><a href="${esc(evUrl(i, e))}" target="_blank" rel="noopener"><img alt="${esc(e.caption || "screenshot")}" src="${esc(evUrl(i, e))}"></a>${e.caption ? `<figcaption>${esc(e.caption)}</figcaption>` : ""}</figure>`).join("")}
		${links.length ? `<div class="links"><span class="lbl">LINKS</span>${links.map((e) => `<a href="${esc(e.url)}" target="_blank" rel="noopener noreferrer">${esc(e.caption || e.url)}</a>`).join("")}</div>` : ""}
	</div>`;
}

// A ruling's scope: who it binds. Steward only (the default), one repo's builders and butlers, or every agent everywhere.
const SCOPE_TEXT = { steward: "Steward only", everywhere: "Everywhere, every agent" };
const scopeLabel = (s) => SCOPE_TEXT[s] ?? (String(s).startsWith("repo:") ? `This repo: ${String(s).slice(5)}` : String(s));
const scopeOf = (i) => S.scope[i.id] ?? i.proposedScope ?? "steward";
function scopeChoices(i) {
	const out = ["steward"];
	if (i.repo) out.push(`repo:${i.repo}`);
	const p = i.proposedScope;
	if (p && !out.includes(p) && p !== "everywhere") out.push(p);
	out.push("everywhere");
	return out;
}
function scopeSelect(id, cur, choices, attrs = "") {
	return `<label class="scope">Applies to <select id="${esc(id)}" ${attrs} aria-label="Who the ruling binds">${choices.map((c) => `<option value="${esc(c)}" ${c === cur ? "selected" : ""}>${esc(scopeLabel(c))}</option>`).join("")}</select></label>`;
}
// ---- risk radar and tradeoffs (src/core/items/risk.ts, tradeoffs.ts) ----
// Keep the drawing in step with inline.js (riskBlock, tradeoffTable). The server sends the radar's axes with their level words (riskView); there
// is no overall score to show, only seven dots: low ok, medium warn, high danger. Tapping or focusing a dot reads it into the note under the radar.
const riskChipHtml = (i) => (i.riskView?.flagged ? `<span class="t-risk">${esc(i.riskView.chip)}</span>` : "");
// The radar from the server's geometry (src/risk/radar.ts): rings, spokes, labels, the shape, and one focusable dot per dimension.
function radarSvg(r) {
	const g = r.radar, n = (v) => Number(v), byKey = Object.fromEntries(r.axes.map((x) => [x.key, x]));
	const parts = g.rings.map((p) => `<polygon class="ring" points="${esc(p)}"></polygon>`);
	for (const s of g.spokes) {
		parts.push(`<line class="axis" x1="${n(g.center.x)}" y1="${n(g.center.y)}" x2="${n(s.end.x)}" y2="${n(s.end.y)}"></line>`);
		parts.push(`<text class="rlbl" x="${n(s.label.x)}" y="${n(s.label.y)}" text-anchor="${esc(s.label.anchor)}">${esc(s.label.text)}</text>`);
	}
	if (g.shape) parts.push(`<polygon class="shape" points="${esc(g.shape)}"></polygon>`);
	for (const d of g.dots) {
		const x = byKey[d.key];
		if (!x) continue;
		parts.push(`<g class="rdot lv-${esc(x.level)}" tabindex="0" role="button" data-risk-dim="${esc(x.key)}" aria-label="${esc(`${x.label}: ${x.level}, ${x.words}. ${x.why}`)}"><circle class="hit" cx="${n(d.x)}" cy="${n(d.y)}" r="15"></circle><circle class="dotfill" cx="${n(d.x)}" cy="${n(d.y)}" r="6.5"></circle></g>`);
	}
	return `<svg class="radar" viewBox="${esc(g.viewBox)}" role="group" aria-label="Risk radar">${parts.join("")}</svg>`;
}
// The asker's recommendation, beside the radar: approve, reject or modify (with what to change), and why. Required on a flagged item.
const REC_WORD = { approve: "Approve", reject: "Reject", modify: "Modify" };
function recommendationHtml(i) {
	const x = i.recommendation;
	if (!x?.action) return "";
	return `<div class="risk-rec rec-${esc(x.action)}"><span class="lbl">RECOMMENDATION</span><b>${esc(REC_WORD[x.action] || x.action)}</b>${x.modify ? `<span class="rec-modify">Change: ${esc(x.modify)}</span>` : ""}<span class="rec-why">${esc(x.why)}</span></div>`;
}
function riskHtml(i) {
	const r = i.riskView;
	if (!r?.axes?.length) return i.recommendation?.action ? `<div class="risk">${recommendationHtml(i)}</div>` : "";
	const line = (x) => `<li class="lv-${esc(x.level)}" data-risk-line="${esc(x.key)}"><b>${esc(x.label)}</b> <span class="lvl">${esc(x.level)}</span> <span class="words">(${esc(x.words)})</span><span class="why">${esc(x.why)}</span></li>`;
	// A phone reads the seven levels as a two-column list in place of the radar (app.css); the Risk by dimension list below still says why.
	const cell = (x) => `<li class="lv-${esc(x.level)}"><span class="rg-n">${esc(x.label)}</span><span class="pips" aria-hidden="true"><i></i><i></i><i></i></span><span class="sr"> ${esc(x.level)}</span></li>`;
	return `<div class="risk${r.flagged ? " flagged" : ""}"><span class="lbl">${r.source === "command" ? "RISK FROM THE APPROVAL REQUEST" : "RISK, AS THE THREAD DECLARED IT"}${r.flagged ? ` · <span class="t-risk">${esc(r.chip)}</span>` : ""}</span>
		<ul class="rgrid">${r.axes.map(cell).join("")}</ul>
		<div class="risk-body">${radarSvg(r)}<div class="risk-side">${recommendationHtml(i)}<p class="risk-note" aria-live="polite">Tap or focus a dot to read it.</p></div></div>
		<details class="risk-list"${r.source === "command" ? " open" : ""}><summary>Risk by dimension</summary><ul>${r.axes.map(line).join("")}</ul></details></div>`;
}
// A dot read into the note: the dimension, its level in words, and the thread's line why.
function showRisk(dot) {
	const card = dot.closest("[data-card]");
	const i = card ? S.cards.find((c) => c.id === card.dataset.card) : current();
	const x = i?.riskView?.axes?.find((a) => a.key === dot.dataset.riskDim);
	const note = dot.closest(".risk")?.querySelector(".risk-note");
	if (!x || !note) return;
	note.innerHTML = `<b>${esc(x.label)}: ${esc(x.level)}</b> (${esc(x.words)}). ${esc(x.why)}`;
	note.className = `risk-note lv-${x.level}`;
	for (const d of dot.closest("svg").querySelectorAll(".rdot")) d.classList.toggle("on", d === dot);
}
// Rows are the options, columns the concerns the choice turns on (high = serves it best), the recommended option marked.
const PIPS = { high: "●●●", medium: "●●○", low: "●○○" };
function tradeoffHtml(i) {
	const opts = i.options || [];
	const first = opts.find((o) => o.tradeoffs);
	if (!first) return "";
	const concerns = Object.keys(first.tradeoffs);
	const cell = (lvl) => `<td class="tv-${esc(lvl)}"><span class="pips" aria-hidden="true">${PIPS[lvl] || ""}</span><span class="tw"> ${esc(lvl)}</span></td>`;
	const row = (o, k) => `<tr${k === i.recommended ? ' class="rec-row"' : ""}><th scope="row">${inlineHtml(o.label)}${k === i.recommended ? '<span class="rec">RECOMMENDED</span>' : ""}</th>${concerns.map((c) => cell(o.tradeoffs?.[c])).join("")}</tr>`;
	return `<div class="tradeoffs"><span class="lbl">TRADEOFFS · how well each option serves each concern</span><div class="tscroll"><table class="ttable">
		<thead><tr><th scope="col">Option</th>${concerns.map((c) => `<th scope="col">${esc(c)}</th>`).join("")}</tr></thead>
		<tbody>${opts.map(row).join("")}</tbody></table></div></div>`;
}

function doesHtml(i) {
	const pick = i.options[defaultPick(i)];
	const settles = `Settles this question only. ${esc(i.thread)} hears “${inlineHtml(pick?.label ?? "")}”${S.note[i.id] ? " with your note" : ""}, and nothing else changes.`;
	const wording = S.wording[i.id] ?? i.proposedRuling ?? "";
	const editing = S.editing[i.id] || !i.proposedRuling;
	return `<div class="does"><span class="lbl">WHAT YOUR ANSWER DOES</span><span>${settles}</span>
		<div class="rule">
			<span class="why">${i.proposedRuling ? "I'd also save a standing ruling, so later questions like this don't come to you:" : "No ruling is proposed. You can write one, so later questions like this don't come to you:"}</span>
			${editing ? `<textarea id="wording" rows="2" aria-label="Ruling wording" placeholder="What the ruling decides">${esc(wording)}</textarea>` : `<span class="quote">“${esc(wording)}”</span>`}
			<div class="ctl"><label><input type="checkbox" id="save" ${S.save[i.id] ? "checked" : ""}> Save as a ruling <span class="kbd">S</span></label>
			${scopeSelect("scope", scopeOf(i), scopeChoices(i))}
			${i.proposedRuling && !S.editing[i.id] ? '<button type="button" class="linkbtn" data-act="edit-wording">Edit the wording</button>' : ""}
			<span class="safe">Nothing is saved unless you check this.</span></div>
		</div></div>`;
}

// Context with no newline stays one paragraph. Otherwise runs of "- " or "• " lines become one list; other lines are paragraphs.
function contextHtml(text) {
	const s = String(text);
	if (!s.includes("\n")) return `<p class="context">${inlineHtml(s)}</p>`;
	let out = "", open = false;
	for (const raw of s.split("\n")) {
		const line = raw.replace(/\r$/, "");
		const b = /^(?:- |• )(.*)$/.exec(line);
		if (b) { out += (open ? "" : "<ul>") + `<li>${inlineHtml(b[1])}</li>`; open = true; continue; }
		if (open) { out += "</ul>"; open = false; }
		if (line.trim()) out += `<p>${inlineHtml(line)}</p>`;
	}
	return `<div class="context">${out}${open ? "</ul>" : ""}</div>`;
}

// A thread's link: only the page's own /open route (it sends the device on to the app, src/web/thread-links.ts). No browser opens a
// t3-thread:// link, and a card's raw link is never made an href: without /open there is no link, as in the inline view.
// Opened in this tab: a tap on it is redirected straight to the app, and if no app takes it the browser stays on this page.
const threadHref = (x) => (typeof x.open === "string" && /^\/open\/[^/?#]+\/[^/?#]+$/.test(x.open) ? x.open : undefined);
function detailHtml() {
	const i = current();
	const v = visible();
	if (!i) return `<section class="detail" aria-label="Selected decision"><div class="empty">Pick a decision on the left.</div></section>`;
	const kind = KINDS.find((k) => k.kind === i.kind);
	// The thread link lives in the row of buttons along the bottom (actionsHtml); with no link, the crumbs say where the thread is.
	const link = threadHref(i) ? "" : `<span class="open">${esc(i.server)} · ${esc(i.threadId || "")}</span>`;
	const done = S.sideTab ? 0 : S.done;
	const pos = done + S.sel + 1, total = S.sideTab ? v.length : S.total || v.length;
	const mtop = `<div class="mtop"><a href="/" data-nav="/" aria-label="Back to decisions">${ICON.back}</a><span class="pos">${S.sel + 1} of ${v.length}</span><div class="bar" aria-hidden="true">${Array.from({ length: Math.min(total, 12) }, (_, k) => `<span class="${k < done ? "done" : k === pos - 1 ? "here" : ""}"></span>`).join("")}</div>${themeBtn()}<button type="button" class="more" data-act="more" aria-label="More ways to handle this" aria-haspopup="dialog" aria-expanded="${S.sheet === i.id && isPhone()}" ${busy() ? "disabled" : ""}>${ICON.more}</button></div>`;
	// The phone opens the note and the ruling's wording only when asked (app.css); desktop shows both always.
	const cls = `detail${S.noteOpen[i.id] || S.note[i.id] ? " note-open" : ""}${S.save[i.id] ? " rule-on" : ""}`;
	const head = `<div class="crumbs"><span class="chip ${i.kind}">${kind.chip}</span>${riskChipHtml(i)}<span>${esc(i.thread)}</span><span>${agoLong(i.createdAt)}</span>${i.blocks ? `<span>${esc(i.blocks)}</span>` : ""}${link}</div>
		<div class="headline"><h1 tabindex="-1">${esc(i.title)}</h1>${i.context ? contextHtml(i.context) : ""}${!i.secret && i.details ? `<details class="technical-details"><summary>Details</summary><pre>\n${esc(i.details)}</pre></details>` : ""}</div>`;
	if (i.cardRequest && !i.secret) {
		// A card pointer is never answered here: the card is acted on in its own thread. Dismiss stops tracking this item without answering the card.
		return `${mtop}<section class="${cls}" aria-label="Selected decision">${head}${riskHtml(i)}
			<div class="secret"><b>Act on the question card itself.</b><span>This question points to a question card waiting in its thread. Answer or approve it there. Dismiss stops tracking this item and does not answer the card.</span>
			${threadHref(i) ? `<a href="${esc(threadHref(i))}">Open ${esc(i.thread)} in T3</a>` : `<span>Open “${esc(i.thread)}” on ${esc(i.server)} in T3.</span>`}</div>
			${actionsHtml(i, false, NOT_NOW_BTN)}${dockHtml(i, false)}
		</section>${sheetHtml(i, false)}`;
	}
	if (i.secret) {
		return `${mtop}<section class="${cls}" aria-label="Selected decision">${head}
			<div class="secret"><b>This needs a secret.</b>${i.secretRequest === "ended" ? `<span class="expired">Request expired. Its secret box is closed: ask the thread to reopen it.</span>` : `<span>Enter it in its own thread. This page never takes a secret value, and the Steward never sees one.</span>`}
			${threadHref(i) ? `<a href="${esc(threadHref(i))}">Open ${esc(i.thread)} in T3</a>` : `<span>Open “${esc(i.thread)}” on ${esc(i.server)} in T3.</span>`}</div>
			${actionsHtml(i, false, NOT_NOW_BTN)}${dockHtml(i, false)}
		</section>${sheetHtml(i, false)}`;
	}
	const pick = defaultPick(i);
	const opts = i.options.map((o, k) => `<label class="opt ${k === pick ? "on" : ""}"><input type="radio" name="opt" value="${k}" ${k === pick ? "checked" : ""}>
		<span class="txt"><span class="lbl">${inlineHtml(o.label)}${k === i.recommended ? '<span class="rec">RECOMMENDED</span>' : ""}</span>${o.detail ? `<span class="det">${inlineHtml(o.detail)}</span>` : ""}</span>
		${k < 9 ? `<span class="kbd">${k + 1}</span>` : ""}</label>`).join("");
	const sl = shortLabel(plainLabel(i.options[pick]?.label ?? ""));
	return `${mtop}<section class="${cls}" aria-label="Selected decision">${head}${riskHtml(i)}${evidenceHtml(i)}
		<fieldset class="answer"><legend class="legend">YOUR ANSWER</legend>${opts}</fieldset>${tradeoffHtml(i)}
		<div class="note"><label for="note">Note to the thread (optional) <span class="kbd">R</span></label><textarea id="note" rows="2" placeholder="Anything the thread should know with your answer.">${esc(S.note[i.id] || "")}</textarea></div>
		${doesHtml(i)}
		${actionsHtml(i, true, `<button type="button" class="btn-answer lead" data-act="answer" ${busy() ? "disabled" : ""}>Answer${sl ? ` ${esc(sl)}` : ""} <span class="kbd">Enter</span></button>${NOT_NOW_BTN}`)}${dockHtml(i, true)}
	</section>${sheetHtml(i, true)}`;
}

function renderQueue() {
	const batch = visible().filter((i) => i.batchable).length;
	app.className = `app ${S.route === "item" ? "on-item" : ""}${S.healthOpen ? " health-open" : ""}`;
	app.innerHTML = `${header()}<details><summary>${esc(S.health ? `Steward: ${S.health.verdict} · ${S.health.at}${Date.now() - Date.parse(S.health.at) > 2 * 3600_000 ? " · stale" : ""}` : "Steward health: awaiting first measurement")}</summary><pre>${esc(S.health?.report ?? "")}${S.overhead ? esc(`\n\nOverhead (24 h): ${S.overhead.line}${S.overhead.crossed.map((c) => `\nOver threshold: ${c}`).join("")}${S.overhead.open ? `\nInvestigation ${S.overhead.open} is open.` : ""}${S.overhead.unavailable.map((u) => `\nUnavailable: ${u}`).join("")}`) : ""}</pre></details><main class="main">${listHtml()}${detailHtml()}</main>${cardsHtml()}
		<footer class="hints"><span><span class="kbd">J</span> <span class="kbd">K</span> move</span><span><span class="kbd">1</span>–<span class="kbd">9</span> choose</span><span><span class="kbd">Enter</span> answer</span><span><span class="kbd">H</span> not now</span><span><span class="kbd">R</span> note</span><span><span class="kbd">S</span> save as ruling</span><span><span class="kbd">Shift</span> <span class="kbd">Enter</span> accept every recommendation</span><span class="right">Only-you items and secrets never batch</span></footer>
		<footer class="mbar q-mbar"><button type="button" class="btn-primary" data-act="accept-all" ${batch ? "" : "disabled"}>Accept ${batch} recommendation${batch === 1 ? "" : "s"}</button></footer>${heldToastHtml()}`;
}

// An answer's body: the choice, the note, and the ruling as they stand when it is sent.
function answerBody(i, choice) {
	const body = { choice, note: S.note[i.id] || undefined, saveRuling: Boolean(S.save[i.id]) };
	if (S.save[i.id]) { body.rulingWording = S.wording[i.id] ?? i.proposedRuling; body.rulingScope = scopeOf(i); }
	return body;
}
async function answerCurrent() {
	const i = current();
	if (!i || i.secret || i.cardRequest || busy() || sheetOpen()) return;
	await answerItem(i, defaultPick(i), true);
}
// Progress counts Waiting items only, by the list the item is in, not the tab open when the reply lands.
const isWaiting = (i) => S.items.some((x) => x.id === i.id);
// Runs an item action (answer, direction, dismiss, snooze, not now) with every control held and the action tracked as in flight, then reads the
// queue again and moves off the item, unless the person went somewhere else meanwhile (#246). On a phone the item screen goes on to the next
// one: `after` names it when the item stays in the list (Not now puts it last), else it is whatever now holds the item's place.
async function mutate(run, { moveOn = true, after } = {}) {
	const nav = navSeq;
	const onItem = S.route === "item" && parseRoute().route === "item";
	const land = fly();
	const finish = () => { S.busy = false; land(); };
	S.busy = true; render();
	try {
		await run();
		finish();
		if (nav !== navSeq) return;
		await load();
		if (nav !== navSeq) return;
		// Desktop draws the item now selected: load() drew the one in the old place, and its Answer must never post for another (Sol, #261).
		if (after) { reselect(after); if (!onItem) render(); }
		const next = after === undefined || current()?.id === after ? moveToShown(onItem) : undefined;
		if (onItem && moveOn) go(next ? `/item/${next.id}` : "/", true);
	} catch (e) {
		finish();
		if (nav !== navSeq) toast(e.message, true);
		else failed(e);
	}
}
async function answerItem(i, choice, moveOn) {
	const waiting = isWaiting(i);
	await mutate(async () => {
		const r = await api(`/api/items/${encodeURIComponent(i.id)}/answer`, answerBody(i, choice));
		if (waiting) S.done++;
		toast(`Answered “${i.title}”${r.ruling ? `, and saved ruling ${r.ruling} (${scopeLabel(r.scope ?? "steward")})` : ""}. ${r.to === "thread" ? "It goes straight to its thread." : "Recorded; the wake to the Steward is queued."}`);
	}, { moveOn });
}
// Direction sends the note with no option chosen, so the note is required. Dismiss sends it if there is one. Neither is an answer to the question.
// A secret and a card pointer may be dismissed (never directed): that stops tracking them and never enters a secret or answers the card.
async function settleCurrent(kind) {
	const i = current();
	if (!i || busy()) return;
	if (kind === "direction" && (i.secret || i.cardRequest)) return;
	const note = (S.note[i.id] || "").trim();
	if (kind === "direction" && !note) { S.noteOpen[i.id] = true; S.sheet = false; render(); toast("Write your direction in the note first. It goes to the Steward with no option chosen.", true); document.getElementById("note")?.focus(); return; }
	const waiting = isWaiting(i);
	await mutate(async () => {
		await api(`/api/items/${encodeURIComponent(i.id)}/${kind}`, { note: note || undefined });
		delete S.note[i.id];
		if (waiting) S.done++;
		toast(kind === "direction" ? `Direction sent on “${i.title}”. The Steward reads your note; no option was chosen.` : `Dismissed “${i.title}”. It is off the queue and nothing was answered.`);
	});
}
async function snoozeCurrent(at) {
	const i = current();
	if (!i || busy()) return;
	await mutate(async () => {
		const r = await api(`/api/items/${encodeURIComponent(i.id)}/snooze`, { until: at.toISOString() });
		delete S.panel[i.id];
		toast(`Snoozed “${i.title}” until ${when(r.until)}. It comes back by itself.`);
	});
}
// A custom time is read in this browser's own time zone; the server checks it is ahead of now and within a year.
function snoozeCustom() {
	const v = document.getElementById("snooze-custom")?.value;
	const at = v ? new Date(v) : undefined;
	if (!at || Number.isNaN(at.getTime())) { toast("Pick a date and time first.", true); return; }
	snoozeCurrent(at);
}
async function unsnooze(id) {
	try { await api(`/api/items/${encodeURIComponent(id)}/unsnooze`, {}); toast("Back on the active list."); await load(); } catch (e) { failed(e); }
}
// Not now puts the item last, so the item in sight after it (or the first, from the last) is next. With nothing else waiting, a phone goes to the list.
async function notNow() {
	const i = current();
	if (!i || busy()) return;
	const n = visible()[shownFrom(S.sel + 1, 1, true)];
	const after = n && n.id !== i.id ? n.id : undefined;
	await mutate(async () => {
		await api(`/api/items/${encodeURIComponent(i.id)}/not-now`, {});
		toast("Moved to the end of the queue.");
	}, { after: after ?? null });
}
// Accept all answers every listed item that may batch with its recommended answer, at once, with no review step (Nathan, 2026-12-27: "it
// should just accept them and close them"). Only-you items, secrets and flagged risks never batch (the server's batchable). No ruling is
// saved: a ruling is offered on an item's own answer. `repo` (a review group's Accept, #261) narrows it to that repository; "" is Other.
async function acceptAll(repo) {
	if (busy()) return;
	const items = visible().filter((i) => i.batchable && (repo === undefined || repoOf(i) === repo));
	if (!items.length) return;
	const waiting = items.filter(isWaiting).map((i) => i.id);
	// It is in flight as an action is: Back waits for its reply (#246).
	const land = fly();
	S.busy = true; render();
	try {
		const r = await api("/api/accept-all", { ids: items.map((i) => i.id) });
		S.done += r.answered.filter((id) => waiting.includes(id)).length;
		toast(`Accepted ${r.answered.length}${repo === undefined ? "" : ` in ${repo ? items[0].repo : "Other"}`}.${r.skipped.length ? ` Left ${r.skipped.length} for you.` : ""}`);
		S.busy = false; land();
		await load();
	} catch (e) { S.busy = false; land(); failed(e); }
}

// ---- cards waiting in other threads ----
// A question card is answered with one tap. An approval or a goal proposal takes two, and the second is the SERVER's: the first asks it for a
// single-use confirmation bound to this card as shown, this choice and this browser session; the second presents it. The page cannot skip
// the step (a request without it is refused), and it only shows what the server has already decided.
const CARD_KIND = { question: "QUESTION CARD", approval: "APPROVAL", goal: "GOAL PROPOSAL", secret: "SECRET · IN ITS THREAD", link: "LINK · IN ITS THREAD" };
const confirmable = (c) => c.type === "approval" || c.type === "goal";
const cardPick = (c) => S.cpick[c.id] ?? (Number.isInteger(c.recommended) ? c.recommended : -1);
const armedFor = (c) => { const a = S.carm[c.id]; return a && a.choice === cardPick(c) && a.sig === c.sig && a.expiresAt > Date.now() ? a : undefined; };
// Dismiss on every mirrored kind (Nathan, 2026-11-15 #68 / B2): hides the card from these views only; the thread request stays live.
const cardDismiss = (c) => `<div class="item-actions" role="group" aria-label="Ways to handle this card"><button type="button" class="mini" data-cact="dismiss" data-cid="${esc(c.id)}" title="Hide from these views; the thread request stays">Dismiss</button></div>`;
function cardHtml(c) {
	const head = `<div class="crumbs"><span class="chip ${esc(c.type)}">${esc(CARD_KIND[c.type] || c.type)}</span><span>${esc(c.threadTitle)}</span><span>${esc(c.server)}</span>${threadHref(c) ? `<a class="open" href="${esc(threadHref(c))}">Open thread</a>` : ""}</div>
		<div class="headline"><h1>${esc(c.header || "Question")}</h1>${c.question ? contextHtml(c.question) : ""}</div>${c.command ? `<pre class="cmd">${esc(c.command)}</pre>` : ""}${riskHtml(c)}`;
	if (!c.answerable) return `<article class="ccard" data-card="${esc(c.id)}">${head}<div class="secret"><span>${esc(c.why || "Answer it in its thread.")}</span></div>${cardDismiss(c)}</article>`;
	const pick = cardPick(c), armed = armedFor(c);
	const opts = c.options.map((o, k) => `<label class="opt ${k === pick ? "on" : ""}"><input type="radio" name="copt-${esc(c.id)}" data-cid="${esc(c.id)}" value="${k}" ${k === pick ? "checked" : ""}><span class="txt"><span class="lbl">${inlineHtml(o.label)}${k === c.recommended ? '<span class="rec">RECOMMENDED</span>' : ""}</span>${o.detail ? `<span class="det">${inlineHtml(o.detail)}</span>` : ""}</span></label>`).join("");
	const choice = esc(plainLabel(c.options[pick]?.label ?? ""));
	const label = pick < 0 ? "Pick an option" : armed ? `Tap again to confirm: ${choice}` : confirmable(c) ? choice : `Answer ${choice}`;
	return `<article class="ccard" data-card="${esc(c.id)}">${head}<fieldset class="answer"><legend class="legend">YOUR ANSWER</legend>${opts}</fieldset>
		<div class="buttons"><button type="button" class="btn-answer" data-cact="answer" data-cid="${esc(c.id)}" ${pick < 0 || S.cbusy[c.id] ? "disabled" : ""}>${label}</button></div>
		${cardDismiss(c)}${armed ? '<div class="from">This is an approval: it needs this second tap, which expires in a minute. Changing the option cancels it.</div>' : ""}</article>`;
}
function cardsHtml() {
	if (S.sideTab) return "";
	if (!S.cards.length) return "";
	return `<section class="cards" aria-label="Waiting in threads"><div class="group"><span class="dot"></span>WAITING IN THREADS · ${S.cards.length}<button type="button" class="linkbtn" data-cact="refresh">Refresh</button></div>${S.cards.map(cardHtml).join("")}</section>`;
}
async function cardAct(act, id) {
	if (act === "refresh") { await load(); return; }
	const c = S.cards.find((x) => x.id === id);
	if (act === "dismiss") {
		if (!c || S.cbusy[id]) return;
		if (!confirm(`Dismiss “${c.header || c.question || "this card"}”? It leaves these views only. The thread request stays live and nothing is answered.`)) return;
		S.cbusy[id] = true; render();
		try {
			await api(`/api/cards/${encodeURIComponent(id)}/dismiss`, {});
			delete S.carm[id];
			S.cards = S.cards.filter((x) => x.id !== id);
			toast("Dismissed from these views. The thread request is unchanged.");
		} catch (e) { toast(e.message, true); if (conflict(e)) load(); } finally { delete S.cbusy[id]; render(); }
		return;
	}
	const choice = c ? cardPick(c) : -1;
	if (!c || !c.answerable || choice < 0 || S.cbusy[id]) return;
	const armed = armedFor(c);
	S.cbusy[id] = true; render();
	try {
		if (confirmable(c) && !armed) {
			const r = await api(`/api/cards/${encodeURIComponent(id)}/confirm`, { choice, sig: c.sig });
			S.carm[id] = { challenge: r.challenge, choice, sig: c.sig, expiresAt: r.expiresAt };
			toast(`Tap again within ${Math.round(r.expiresInMs / 1000)} seconds to confirm: ${r.decision}.`);
			setTimeout(() => { if (S.carm[id] && S.carm[id].expiresAt <= Date.now() + 100) { delete S.carm[id]; render(); } }, r.expiresInMs + 200);
		} else {
			const r = await api(`/api/cards/${encodeURIComponent(id)}/answer`, { choice, sig: c.sig, ...(confirmable(c) ? { challenge: armed.challenge } : {}) });
			delete S.carm[id];
			S.cards = S.cards.filter((x) => x.id !== id);
			toast(`${r.choice || "Answered"}. It goes to its thread.`);
		}
	} catch (e) { delete S.carm[id]; toast(e.message, true); if (conflict(e)) load(); } finally { delete S.cbusy[id]; render(); }
}

// ---- rulings ----
const RFILTERS = [
	["all", "All"], ["unconfirmed", "Unconfirmed"], ["proposed", "Proposed"], ["chat", "From chat"], ["card", "From a question card"], ["retired", "Retired"],
];
const rvisible = () => {
	const f = S.rfilter;
	const live = S.rulings.filter((r) => r.status !== "retired");
	const list = f === "all" ? live : f === "unconfirmed" ? live.filter((r) => !r.confirmed) : f === "proposed" ? live.filter((r) => r.status === "proposed")
		: f === "chat" ? live.filter((r) => r.source === "chat") : f === "card" ? live.filter((r) => r.source === "card") : S.rulings.filter((r) => r.status === "retired");
	// Unconfirmed first, then newest.
	return [...list].sort((a, b) => Number(a.confirmed) - Number(b.confirmed) || b.date.localeCompare(a.date) || Number(b.id.slice(1)) - Number(a.id.slice(1)));
};
const rretired = (r) => r.retiredHow === "only this once" ? "only this once" : r.retiredHow === "superseded" ? `superseded${r.supersededBy ? ` by ${r.supersededBy}` : ""}` : r.retiredHow === "duplicate" ? `duplicate${r.supersededBy ? ` of ${r.supersededBy}` : ""}` : r.retiredHow === "expired" ? "expired" : r.retiredHow === "until-closed" ? `retired when ${r.untilClosed ?? "its task"} closed` : "retired";
const rbound = (r) => [r.expires ? `expires ${r.expires}` : "", r.until ? `until ${r.until}` : "", r.untilClosed ? `until ${r.untilClosed} closes` : ""].filter(Boolean).join(", ");
const rcopy = (x) => `${x.id} (${scopeLabel(x.scope ?? "steward")}${rbound(x) ? `, ${rbound(x)}` : ""})`;
const sameScope = (a, b) => String(a ?? "steward").toLowerCase() === String(b ?? "steward").toLowerCase();
const covers = (outer, inner) => {
	const a = String(outer ?? "steward").toLowerCase(), b = String(inner ?? "steward").toLowerCase();
	return a === b || a === "everywhere" || (b === "steward" && a !== "steward");
};
const strictlyCovers = (outer, inner) => covers(outer, inner) && !sameScope(outer, inner);
const sameRulingText = (a, b) => String(a).replace(/\s+/g, " ").trim().toLowerCase() === String(b).replace(/\s+/g, " ").trim().toLowerCase();
const draftCopies = (r) => {
	const scope = S.rscope[r.id] ?? r.scope ?? "steward";
	const decides = S.rwording[r.id] ?? r.decides;
	if (!sameRulingText(decides, r.decides)) return [];
	return S.rulings.filter((x) => x.id !== r.id && x.status === "in-force" && !x.expired && sameRulingText(x.words, r.words) && sameRulingText(x.decides, r.decides) && strictlyCovers(scope, x.scope ?? "steward"));
};
const previewCopy = (x) => ({ id: x.id, scope: x.scope ?? "steward", ...(x.expires ? { expires: x.expires } : {}), ...(x.until ? { until: x.until } : {}), ...(x.untilClosed ? { untilClosed: x.untilClosed } : {}) });
function paintDraftCopies(r) {
	const copies = draftCopies(r);
	const narrow = document.getElementById("rnarrow");
	const btn = document.getElementById("rretire");
	if (narrow) {
		narrow.hidden = !copies.length;
		const line = narrow.querySelector?.(".from") ?? narrow;
		line.textContent = copies.length ? `Narrower copies still in force: ${copies.map(rcopy).join("; ")}` : "";
	}
	if (btn) {
		btn.hidden = !copies.length;
		if (copies.length) btn.textContent = `Confirm and retire ${copies.map((x) => x.id).join(", ")}`;
	}
}
const rscopeChoices = (r) => [...new Set(["steward", ...(String(r.scope).startsWith("repo:") ? [r.scope] : []), "everywhere"])];
const rstate = (r) => r.status === "retired" ? `<div class="state off">${esc(rretired(r))}</div>`
	: r.expired ? `<div class="state warn">expired ${esc(r.expires)}</div>`
	: r.status === "proposed" ? (r.pendingFeedback ? '<div class="state warn">rewording requested</div>' : '<div class="state warn">proposed, not in force</div>') : r.confirmed ? '<div class="state">confirmed</div>' : '<div class="state warn">unconfirmed</div>';

function renderRulings() {
	const live = S.rulings.filter((r) => r.status !== "retired");
	const inForce = S.rulings.filter((r) => r.status === "in-force" && !r.expired).length;
	const unconf = live.filter((r) => !r.confirmed).length;
	const v = rvisible();
	S.rsel = Math.min(S.rsel, Math.max(0, v.length - 1));
	const sel = v[S.rsel];
	app.className = "app";
	const rows = v.map((r, k) => `<tr class="r" data-rsel="${k}" aria-current="${k === S.rsel}">
		<td><span class="rid">${esc(r.id)}</span>“${esc(r.words)}”<div class="date">${esc(r.date)}${rbound(r) ? ` · ${esc(rbound(r))}` : ""}</div></td>
		<td class="dec">${esc(r.decides)}${r.scope && r.scope !== "steward" ? `<div class="date">Applies to ${esc(scopeLabel(r.scope))}</div>` : ""}</td>
		<td><span class="${r.source === "chat" ? "src-chat" : "src-card"}">${r.source === "chat" ? "Chat" : "Question-card answer"}</span>${rstate(r)}</td>
		<td class="n mono ${r.cited ? "" : "zero"}">${r.cited || "–"}</td></tr>`).join("");
	app.innerHTML = `<header class="top">
		<a class="back" href="/" data-nav="/">${ICON.back.replace('width="22" height="22"', 'width="16" height="16"')}Decisions</a>
		<h2>Standing rulings</h2><span class="sub r">${inForce} in force. Each one answers questions so they never reach you.</span>${themeBtn()}
		<nav class="filters right" aria-label="Filter">${RFILTERS.map(([k, l]) => `<button type="button" data-rfilter="${k}" aria-pressed="${S.rfilter === k}" class="${k === "unconfirmed" ? "warn" : ""}">${l}</button>`).join("")}</nav>
	</header>
	${unconf ? `<div class="banner">${ICON.warn}<span>${unconf} of these began as answers on question cards that I saved as rulings myself, or are proposals. Confirm, edit or retire each one. From now on, a ruling is in force only when you confirm it.</span><button type="button" class="btn-yellow" data-act="review-unconfirmed">Review them one by one</button></div>` : ""}
	<main class="rmain">
		<section class="rtable" aria-label="Rulings"><table><thead><tr><th scope="col">Your words</th><th scope="col">What it decides</th><th scope="col">From</th><th scope="col" class="n">Cited</th></tr></thead>
		<tbody>${rows || '<tr><td colspan="4" class="empty">No rulings here.</td></tr>'}</tbody></table>
		<div class="foot">Showing ${v.length} of ${S.rulings.length}. Cited counts decisions that named the ruling by its ID; a dash means none has yet.</div></section>
		${sel ? rasideHtml(sel) : ""}
	</main>`;
}

function rasideHtml(r) {
	const label = r.status === "retired" ? ["RETIRED", "off"] : r.expired ? ["EXPIRED, NOT IN FORCE", "warn"] : r.status === "proposed" ? ["PROPOSED, NOT IN FORCE", "warn"] : r.confirmed ? ["IN FORCE", "ok"] : ["UNCONFIRMED", "warn"];
	const from = r.source === "chat" ? `Your words in chat, ${esc(r.date)}` : `Your answer on a question card, ${esc(r.date)}`;
	const wording = S.rwording[r.id] ?? r.decides;
	const cites = r.recent?.length ? r.recent.map((c) => `<span>${esc(c.decision)}</span>`).join("") : '<span class="zero">Not cited by ID yet.</span>';
	const copyRows = draftCopies(r);
	const copies = copyRows.map(rcopy);
	const retiring = (r.willRetire ?? []).map(rcopy);
	const canConfirm = !r.expired && (!r.confirmed || r.status === "proposed");
	const canFeedback = r.status === "proposed" && !r.expired;
	const fbOpen = canFeedback && Boolean(S.rfeedbackOpen[r.id]);
	const fbText = S.rfeedback[r.id] ?? "";
	const fbSent = canFeedback && r.pendingFeedback
		? `<div class="rfeedback-sent"><span class="from">Rewording requested · waiting for the Steward</span><span class="rfeedback-note">“${esc(r.pendingFeedback.note)}”</span></div>`
		: "";
	const dis = S.busy ? " disabled" : "";
	const fbBox = fbOpen
		? `<div class="stack rfeedback-box"><label for="rfeedback" class="from">Feedback for the Steward</label><textarea id="rfeedback" rows="3" placeholder="What should change in the wording?"${dis}>${esc(fbText)}</textarea><div class="btns"><button type="button" class="btn-blue" data-ract="feedback"${dis}>Send feedback</button><button type="button" class="btn-sm" data-ract="feedback-cancel"${dis}>Cancel</button></div></div>`
		: "";
	const btns = r.status === "retired" ? "" : `<div class="btns">
		${r.expired ? "" : canConfirm ? `<button type="button" class="btn-green" data-ract="confirm"${dis}>Confirm <span class="kbd">Enter</span></button>` : `<button type="button" class="btn-sm" data-ract="edit"${dis}>Save wording <span class="kbd">Enter</span></button>`}
		${canConfirm ? `<button type="button" class="btn-sm" id="rretire" data-ract="confirm-retire"${copies.length ? "" : " hidden"}${dis}>Confirm and retire ${esc(copyRows.map((x) => x.id).join(", "))}</button>` : ""}
		${canFeedback && !fbOpen ? `<button type="button" class="btn-sm" data-ract="feedback-open"${dis}>${r.pendingFeedback ? "Send more feedback" : "Ask for rewording"} <span class="kbd">F</span></button>` : ""}
		<button type="button" class="btn-sm" data-ract="once"${dis}>Only this once <span class="kbd">O</span></button>
		<button type="button" class="btn-sm btn-red" data-ract="retire"${dis}>Retire <span class="kbd">X</span></button></div>`;
	return `<aside class="raside" aria-label="Selected ruling"><span class="status s-${label[1]}">${label[0]} · ${esc(r.id)}</span>
		<div class="stack"><span class="from">${from}</span><span class="words">“${esc(r.words)}”</span></div>
		<div class="stack"><label for="rw" class="from">${r.status === "retired" ? "What it decided" : "Wording I saved (edit before you confirm)"}</label>
		<textarea id="rw" rows="4" ${r.status === "retired" ? "readonly" : dis}>${esc(wording)}</textarea></div>
		${fbSent}${fbBox}
		<div class="stack">${r.status === "retired" ? `<span class="from">Applied to ${esc(scopeLabel(r.scope ?? "steward"))}</span>` : `${scopeSelect("rscope", S.rscope[r.id] ?? r.scope ?? "steward", rscopeChoices(r))}${(S.rscope[r.id] ?? r.scope) !== (r.scope ?? "steward") ? ` <button type="button" class="btn-sm" data-ract="scope"${dis}>Change scope</button>` : ""}`}</div>
		${canConfirm ? `<div class="stack" id="rnarrow"${copies.length ? "" : " hidden"}><span class="from">Narrower copies still in force: ${esc(copies.join("; "))}</span></div>` : ""}${retiring.length ? `<div class="stack"><span class="from">Confirming retires: ${esc(retiring.join("; "))}</span></div>` : ""}
		${r.status === "retired" && (r.retiredWhy || r.supersededBy) ? `<div class="stack"><span class="from">Why it left force: ${esc(rretired(r))}</span><span class="words">${esc(r.retiredWhy || "")}</span></div>` : ""}${rbound(r) ? `<div class="stack"><span class="from">Time-bound: ${esc(rbound(r))}</span></div>` : ""}
		<div class="cites"><span class="lbl">Last cited${r.cited ? ` (${r.cited})` : ""}</span>${cites}</div>${btns}</aside>`;
}

async function rulingAct(action) {
	if (busy()) return;
	const r = rvisible()[S.rsel];
	if (!r || r.status === "retired") return;
	if (action === "feedback-open") {
		if (r.status !== "proposed" || r.expired) return;
		S.rfeedbackOpen[r.id] = true;
		render();
		document.getElementById("rfeedback")?.focus();
		return;
	}
	if (action === "feedback-cancel") {
		delete S.rfeedbackOpen[r.id];
		render();
		return;
	}
	if (action === "feedback") {
		if (r.status !== "proposed" || r.expired) return;
		const note = (S.rfeedback[r.id] ?? "").trim();
		if (!note) {
			toast("Write what should change before sending feedback.", true);
			document.getElementById("rfeedback")?.focus();
			return;
		}
		const land = fly();
		S.busy = true;
		render();
		try {
			const draft = S.rwording[r.id];
			await api(`/api/rulings/${encodeURIComponent(r.id)}/feedback`, { note, ...(draft !== undefined && draft.trim() !== r.decides ? { decides: draft } : {}) });
			delete S.rfeedback[r.id];
			delete S.rfeedbackOpen[r.id];
			delete S.rwording[r.id];
			toast(`Feedback on ${r.id} sent to the Steward.`);
			S.busy = false;
			land();
			await load({ keep: true });
		} catch (e) { S.busy = false; land(); failed(e); }
		return;
	}
	if (action === "retire" && !confirm(`Retire ${r.id}? It stops being a standing ruling.`)) return;
	const scope = S.rscope[r.id];
	const copies = draftCopies(r);
	const retireNarrower = action === "confirm-retire" ? copies.map(previewCopy) : undefined;
	if (action === "confirm-retire" && !retireNarrower.length) return;
	const confirming = action === "confirm" || action === "confirm-retire";
	const land = fly();
	S.busy = true;
	render();
	try {
		await api(`/api/rulings/${encodeURIComponent(r.id)}/${action === "confirm-retire" ? "confirm" : action}`, { decides: S.rwording[r.id] ?? r.decides, ...(scope && scope !== r.scope ? { scope } : {}), ...(retireNarrower?.length ? { retireNarrower } : {}), ...(confirming ? { willRetire: (r.willRetire ?? []).map(previewCopy), expectedDecides: r.decides, expectedScope: r.scope ?? "steward", expectedExpires: r.expires ?? "", expectedUntil: r.until ?? "", expectedUntilClosed: r.untilClosed ?? "" } : {}) });
		delete S.rwording[r.id];
		delete S.rscope[r.id];
		toast({ confirm: `${r.id} confirmed and in force.`, "confirm-retire": `${r.id} confirmed and in force; ${(retireNarrower ?? []).map((x) => x.id).join(", ")} retired.`, edit: `${r.id} wording saved.`, scope: `${r.id} now applies to ${scopeLabel(scope ?? r.scope)}.`, once: `${r.id} settled its one case and is no longer a ruling.`, retire: `${r.id} retired.` }[action]);
		S.busy = false;
		land();
		await load();
	} catch (e) { S.busy = false; land(); failed(e); }
}

function render() {
	if (S.route === "rulings") renderRulings(); else renderQueue();
	// A redraw mid-hold (a snooze ran out) keeps the bar where the hold is; CSP refuses a style="" attribute, so it is set here.
	const bar = S.pending && app.querySelector(".undo-bar");
	if (bar) bar.style.animationDelay = `-${Math.min(UNDO_MS, Date.now() - S.pending.at)}ms`;
	// The toast slides in once: a redraw mid-slide carries on from where the slide was, and one after it draws the toast in place.
	const held = S.pending && app.querySelector(".held");
	if (held) {
		const t = Date.now() - S.pending.at;
		if (t > 250) held.style.animationName = "none"; else held.style.animationDelay = `-${t}ms`;
	}
}
// The dock folds to the recommended choice and opens to all of them (#257).
function toggleDock(open) {
	const i = current();
	if (!i || recOf(i) === undefined || i.options.length < 2) return;
	const now = S.dockOpen === i.id;
	const want = open ?? !now;
	if (want === now) return;
	S.dockOpen = want ? i.id : false;
	render();
}
// A swipe on the dock, as a bottom sheet takes one: up opens it, down folds it (a swipe down in an open dock scrolled into its choices scrolls).
const SWIPE_PX = 40;
let swipe;
app.addEventListener("touchstart", (ev) => {
	const d = ev.target.closest?.(".dock");
	swipe = d && ev.touches?.length === 1 ? { y: ev.touches[0].clientY, top: d.scrollTop } : undefined;
}, { passive: true });
app.addEventListener("touchend", (ev) => {
	const s0 = swipe;
	swipe = undefined;
	const y = ev.changedTouches?.[0]?.clientY;
	if (!s0 || y === undefined) return;
	if (y - s0.y <= -SWIPE_PX) toggleDock(true);
	else if (y - s0.y >= SWIPE_PX && s0.top <= 0) toggleDock(false);
}, { passive: true });
// The More sheet is a modal dialog: opening it moves focus into it, closing puts focus back on the More that opened it.
// Resizing above 760 px hides the phone sheet, so close it without focusing hidden controls or trapping Tab.
function openSheet(trigger) {
	const i = current();
	if (!i || !isPhone()) return;
	S.sheet = i.id; S.sheetFrom = trigger?.closest?.(".mtop") ? ".mtop .more" : '.dock [data-act="more"]';
	render();
	app.querySelector(".sheet button, .sheet a")?.focus();
}
function closeSheet() {
	if (!S.sheet) return;
	const wasOpen = sheetOpen();
	S.sheet = false;
	render();
	if (wasOpen) app.querySelector(S.sheetFrom)?.focus();
}
function closeSheetOnDesktop() {
	if (S.sheet && !isPhone()) { S.sheet = false; render(); }
}
phoneMq?.addEventListener?.("change", closeSheetOnDesktop);
window.addEventListener("resize", closeSheetOnDesktop);

// ---- events ----
app.addEventListener("click", (ev) => {
	const t = ev.target.closest("[data-nav],[data-sel],[data-list],[data-filter],[data-act],[data-rfilter],[data-rsel],[data-ract],[data-cact],[data-snooze],[data-risk-dim],[data-tap]");
	if (!t) return;
	if (t.dataset.riskDim) { showRisk(t); return; }
	const a0 = t.dataset.act;
	if (a0 === "undo") { undoPending(); return; }
	if (a0 === "theme") { toggleTheme(); return; }
	if (a0 === "health") { S.healthOpen = !S.healthOpen; render(); return; }
	// A tap on the sheet's backdrop closes it; a tap inside the sheet is the sheet's.
	if (a0 === "sheet-close") { if (ev.target === t) closeSheet(); return; }
	if (a0 === "dock-toggle") { toggleDock(); return; }
	if (a0 === "rgroup-toggle") { const r = t.dataset.repo ?? ""; S.rclosed[r] = !S.rclosed[r]; const s = shownCurrent(); if (s) reselect(s.id); render(); return; }
	if (a0 === "rgroup-accept") { acceptAll(t.dataset.repo ?? ""); return; }
	// Back sends a held answer, then waits for every action and answer in flight before the page goes back (#246).
	if (t.dataset.nav) {
		sendPendingOnLeave();
		if (inflight()) {
			ev.preventDefault();
			const to = t.dataset.nav;
			const nav = ++navSeq;
			S.sheet = false;
			landed().then(() => { if (nav === navSeq) go(to); });
			return;
		}
	}
	// While an action is in flight only Undo, the theme, health and the dock's fold act. Every other control is drawn disabled; a row is a
	// link, so its click is stopped here. A sent answer alone holds no more than busy() draws: Accept all still opens on the rows listed.
	if (S.busy) { if (t.dataset.sel !== undefined) ev.preventDefault(); return; }
	if (t.dataset.tap !== undefined) { tapAnswer(Number(t.dataset.tap)); return; }
	if (a0 === "more") { if (sheetOpen()) closeSheet(); else openSheet(t); return; }
	if (a0 === "note-open") { openNote(); return; }
	if (a0 === "rule-toggle") { const i = current(); if (i) { S.save[i.id] = !S.save[i.id]; render(); } return; }
	// Every way out of the sheet closes it; Snooze opens its choices inside it.
	if (sheetOpen() && a0 !== "snooze-panel" && a0 !== "snooze-custom") S.sheet = false;
	if (t.dataset.nav) { ev.preventDefault(); sendPendingOnLeave(); go(t.dataset.nav); return; }
	if (t.dataset.sel !== undefined) {
		ev.preventDefault();
		S.sel = Number(t.dataset.sel);
		const i = current();
		if (isPhone()) go(`/item/${i.id}`); else { history.replaceState({}, "", "/"); render(); }
		return;
	}
	if (t.dataset.filter) { S.filter = t.dataset.filter; S.sel = 0; render(); return; }
	if (t.dataset.list) { S.sideTab = t.dataset.list === "ideas" ? "ideas" : t.dataset.list === "reviews" ? "reviews" : false; S.sel = 0; render(); return; }
	if (t.dataset.rfilter) { S.rfilter = t.dataset.rfilter; S.rsel = 0; render(); return; }
	if (t.dataset.rsel !== undefined) { S.rsel = Number(t.dataset.rsel); render(); if (isPhone()) document.querySelector(".raside")?.scrollIntoView({ behavior: "smooth" }); return; }
	if (t.dataset.ract) { rulingAct(t.dataset.ract); return; }
	if (t.dataset.cact) { cardAct(t.dataset.cact, t.dataset.cid); return; }
	if (t.dataset.snooze) { const c = snoozeChoices(new Date()).find((x) => x.id === t.dataset.snooze); if (c) snoozeCurrent(c.at); return; }
	const a = t.dataset.act;
	if (a === "answer") answerCurrent();
	else if (a === "direction" || a === "dismiss") settleCurrent(a);
	else if (a === "snooze-panel") { const i = current(); if (i) { S.panel[i.id] = S.panel[i.id] === "snooze" ? undefined : "snooze"; render(); } }
	else if (a === "snooze-custom") snoozeCustom();
	else if (a === "toggle-snoozed") { S.snoozedOpen = !S.snoozedOpen; render(); }
	else if (a === "unsnooze") unsnooze(t.dataset.id);
	else if (a === "not-now") notNow();
	else if (a === "accept-all") acceptAll();
	else if (a === "edit-wording") { const i = current(); S.editing[i.id] = true; render(); document.getElementById("wording")?.focus(); }
	else if (a === "review-unconfirmed") { S.rfilter = "unconfirmed"; S.rsel = 0; render(); document.getElementById("rw")?.focus(); }
});
// A radar dot is read in place on the keyboard's focus (a tap is the click handler's); no render, so its focus stays.
app.addEventListener("focusin", (ev) => { const d = ev.target.closest?.("[data-risk-dim]"); if (d?.dataset?.riskDim) showRisk(d); });
app.addEventListener("change", (ev) => {
	// Changing the pick on a card cancels any confirmation asked for: it was for the choice that was shown.
	if (ev.target.dataset?.cid && ev.target.name?.startsWith("copt-")) { S.cpick[ev.target.dataset.cid] = Number(ev.target.value); delete S.carm[ev.target.dataset.cid]; render(); return; }
	const i = current();
	if (ev.target.name === "opt" && i) { S.pick[i.id] = Number(ev.target.value); render(); }
	if (ev.target.id === "save" && i) { S.save[i.id] = ev.target.checked; }
	// Picking a scope never ticks Save: saving a ruling is its own tap.
	if (ev.target.id === "scope" && i) { S.scope[i.id] = ev.target.value; render(); }
	if (ev.target.id === "rscope") { const r = rvisible()[S.rsel]; if (r) { S.rscope[r.id] = ev.target.value; render(); } }
});
app.addEventListener("input", (ev) => {
	const i = current();
	if (ev.target.id === "note" && i) S.note[i.id] = ev.target.value;
	if (ev.target.id === "wording" && i) S.wording[i.id] = ev.target.value;
	if (ev.target.id === "rw") { const r = rvisible()[S.rsel]; if (r) { S.rwording[r.id] = ev.target.value; paintDraftCopies(r); } }
	if (ev.target.id === "rfeedback") { const r = rvisible()[S.rsel]; if (r) S.rfeedback[r.id] = ev.target.value; }
});

// A control that Enter or Space activates on its own: with one focused those keys are the control's, never the page's shortcut. (An <input>
// button is already `typing` below, which leaves every key to it.) The letter and digit shortcuts still work with a button focused.
const ACTIVATES = new Set(["BUTTON", "A", "SELECT", "SUMMARY"]);
const ACTIVATES_ROLE = new Set(["button", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "switch", "tab", "treeitem"]);
const ownActivation = (el) => Boolean(el) && (ACTIVATES.has(el.tagName) || ACTIVATES_ROLE.has(el.getAttribute?.("role")));
document.addEventListener("keydown", (ev) => {
	const el = document.activeElement;
	const typing = el && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && el.type !== "radio" && el.type !== "checkbox"));
	// The sheet is modal: Escape closes it, Tab stays inside it, and no page shortcut (including Ctrl/Cmd+Enter) reaches behind it.
	if (sheetOpen()) {
		if (ev.key === "Escape" && !ev.metaKey && !ev.ctrlKey && !ev.altKey) { ev.preventDefault(); closeSheet(); }
		else if (ev.key === "Tab" && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
			const f = [...app.querySelectorAll(".sheet button, .sheet a, .sheet input")];
			const k = f.indexOf(el);
			const to = f[(k + (ev.shiftKey ? -1 : 1) + f.length) % f.length] ?? f[0];
			if (to) { ev.preventDefault(); to.focus(); }
		}
		return;
	}
	if (ev.key === "Escape" && typing) { el.blur(); return; }
	if (ev.metaKey || ev.ctrlKey || ev.altKey) {
		if (typing && el.id !== "snooze-custom" && ev.key === "Enter" && S.route !== "rulings") { ev.preventDefault(); answerCurrent(); }
		if (typing && el.id === "rfeedback" && ev.key === "Enter" && S.route === "rulings" && !busy()) { ev.preventDefault(); rulingAct("feedback"); }
		return;
	}
	if (typing) return;
	// A focused radar dot reads itself on Enter or Space; neither answers the question from there.
	if (el?.dataset?.riskDim !== undefined && (ev.key === "Enter" || ev.key === " ")) { ev.preventDefault(); showRisk(el); return; }
	const k = ev.key;
	if ((k === "Enter" || k === " ") && ownActivation(el)) return;
	if (S.route === "rulings") {
		if (busy()) return;
		const n = rvisible().length;
		if (k === "j" || k === "J") { S.rsel = Math.min(n - 1, S.rsel + 1); render(); }
		else if (k === "k" || k === "K") { S.rsel = Math.max(0, S.rsel - 1); render(); }
		else if (k === "Enter") { const r = rvisible()[S.rsel]; if (r) rulingAct(!r.confirmed || r.status === "proposed" ? "confirm" : "edit"); }
		else if (k === "o" || k === "O") rulingAct("once");
		else if (k === "x" || k === "X") rulingAct("retire");
		else if (k === "f" || k === "F") rulingAct("feedback-open");
		else if (k === "e" || k === "E") { ev.preventDefault(); document.getElementById("rw")?.focus(); }
		else return;
		ev.preventDefault();
		return;
	}
	const i = current();
	if (k === "Enter" && ev.shiftKey) acceptAll();
	else if (k === "j" || k === "J") { const j = shownFrom(S.sel + 1, 1, false); if (j >= 0) S.sel = j; render(); }
	else if (k === "k" || k === "K") { const j = shownFrom(S.sel - 1, -1, false); if (j >= 0) S.sel = j; render(); }
	else if (/^[1-9]$/.test(k) && i && !i.secret && !i.cardRequest) { const c = Number(k) - 1; if (c < i.options.length) { S.pick[i.id] = c; render(); } }
	else if (k === "Enter") answerCurrent();
	else if (k === "h" || k === "H") notNow();
	else if (k === "r" || k === "R") openNote();
	else if ((k === "s" || k === "S") && i && !i.secret && !i.cardRequest) { S.save[i.id] = !S.save[i.id]; render(); }
	else return;
	ev.preventDefault();
});

load();
