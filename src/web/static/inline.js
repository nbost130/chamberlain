// The decision queue for T3's inline chat frames. The Steward renders only a two-line shell that loads this file, so
// showing the queue costs it almost nothing; questions come live from /api/queue. Theme comes from T3's CSS variables.
// This view holds only the VIEW key, and the SERVER enforces what that may do (src/web/view-key.ts): it may GET /api/queue, /api/recent and
// /api/rulings, GET the evidence files a question it reads lists, and POST an item's answer (a choice, never a note, and the offer to save it as a ruling, which
// from here is only a proposal, at any scope, until the full page confirms it), snooze, un-snooze, direction and
// dismiss, and nothing else. Everything acts in place, with no page change. A question's options are a choice list with one answer button under it
// (pick, then answer: Nathan, 2026-11-17); every other button along a card's bottom edge, and on each row of the Snoozed tab, is one tap, one request. It never answers a card or an approval (those are answered on the card itself, in its thread, which its
// link opens), never saves a ruling except with an answer, and never reads one item on its own. No link it shows is a dead end (src/web/inline-links.test.ts). Everything the full page SHOWS of a question, this view shows too (the parity test,
// src/web/inline-parity.test.ts, fails when the page shows a field this view does not).
(() => {
	const SRC = new URL(document.currentScript.src);
	// A phone lays out a page with no viewport tag at desktop width and shrinks it to fit, so the view reads tiny.
	// Shells posted before the tag was added to them get it here.
	try { if (document.head && !document.querySelector('meta[name="viewport"]')) { const m = document.createElement("meta"); m.name = "viewport"; m.content = "width=device-width, initial-scale=1"; document.head.append(m); } } catch { /* a page without a head keeps its layout */ }
	const BASE = SRC.origin;
	// The view key (never the page key: a Decisions post is copied into the thread) rides on this script's own address (?k=). Every call proves it with a
	// header; an <img> or <video> cannot send one, so evidence addresses carry it as ?k= (the server serves the view key a file its question lists, and
	// nothing else by it: src/web/view-key.ts).
	// A 401 means the key is missing, or it was rotated since this view was made: say so instead of showing an empty queue.
	const KEY = SRC.searchParams.get("k") || "";
	const kq = KEY ? `?k=${encodeURIComponent(KEY)}` : "";
	const authFetch = async (url, init = {}) => {
		const r = await fetch(url, { ...init, headers: { ...(init.headers || {}), ...(KEY ? { "x-decision-token": KEY } : {}) } });
		if (r.status === 401) showLocked();
		if (r.status === 401) throw new Error("this view's key no longer works (it was rotated, or its link is old). Ask for a fresh view: run `chamberlain web link`, then send the Decisions setup message again");
		return r;
	};
	// A banner that stays whatever else is on screen: a 401 can come on a refresh, with cards showing, and a "?" count alone would say nothing.
	let lockedShown = false;
	function showLocked() {
		if (lockedShown) return;
		lockedShown = true;
		wrap.insertBefore(el("div", "dq-msg dq-bad dq-locked", "This view's key no longer works (it was rotated, or its link is old). Run `chamberlain web link` and send the Decisions setup message again to bring it back."), wrap.firstChild);
	}
	// ?item=Q-… shows that one question (a Questions-thread card); without it, the whole open queue.
	const ITEM = /^Q-[a-z0-9]{4,16}$/.test(SRC.searchParams.get("item") ?? "") ? SRC.searchParams.get("item") : null;
	// ?view=decisions is the pinned Decisions thread: Waiting, Rulings and Recent tabs that keep themselves current.
	const DASH = SRC.searchParams.get("view") === "decisions";
	const MIN_HEIGHT = "700px";
	const KIND = { "only-you": "ONLY YOU", product: "PRODUCT REVIEW", ruling: "SETS A RULING", idea: "IDEA", review: "REVIEW OF MERGED WORK", thread: "FROM A THREAD", approval: "APPROVAL", goal: "GOAL PROPOSAL", secret: "SECRET · IN ITS THREAD", link: "LINK · IN ITS THREAD" };
	// A card waiting in another thread, shaped like a queue item. It is shown here and answered on the full page.
	const fromCard = (c) => ({ id: c.id, kind: c.type === "question" ? "thread" : c.type, title: c.header || "Question", context: c.question, options: c.options, recommended: c.recommended, riskView: c.riskView, recommendation: c.recommendation, mirrored: c });
	const css = `*{box-sizing:border-box}body{font-family:var(--font-sans);margin:0}
.dq{display:flex;flex-direction:column;gap:12px}.dq-head{display:flex;align-items:center;gap:8px;font-weight:700;font-size:16px}
.dq-count{font-family:var(--font-mono);font-size:12px;padding:2px 8px;border-radius:999px;background:var(--secondary);color:var(--secondary-foreground);font-weight:500}
.dq-reload{margin-left:auto}
.dq-card{background:var(--card);border:1px solid var(--border);border-radius:var(--radius);padding:16px;display:flex;flex-direction:column;gap:10px}
.dq-kind{font-family:var(--font-mono);font-size:11px;letter-spacing:.06em;color:var(--muted-foreground)}
.dq-kind.only-you{color:var(--destructive)}.dq-kind.product{color:var(--chart-4)}.dq-kind.ruling{color:var(--warning)}.dq-kind.idea{color:var(--success)}.dq-kind.review{color:var(--success)}.dq-kind.thread{color:var(--info)}.dq-kind.approval,.dq-kind.secret,.dq-kind.link{color:var(--warning)}.dq-kind.goal{color:var(--primary)}
.dq-cmd{font-family:var(--font-mono);font-size:12px;white-space:pre-wrap;word-break:break-all;background:var(--code-background,var(--muted));border:1px solid var(--border);border-radius:var(--radius);padding:10px;margin:0;max-height:240px;overflow:auto}
.dq-title{font-weight:600;font-size:15px;line-height:1.3}.dq-ctx{font-size:13px;color:var(--muted-foreground);line-height:1.45}.dq-ctx p{margin:0}.dq-ctx>*+*{margin-top:6px}.dq-ctx ul{margin:0;padding-left:18px}.dq-ctx li+li{margin-top:4px}
.dq-details pre{white-space:pre-wrap;overflow-wrap:anywhere}
.dq-ev{display:flex;flex-wrap:wrap;gap:8px}.dq-ev figure{margin:0;display:flex;flex-direction:column;gap:4px;min-width:0;max-width:100%}.dq-ev img{display:block;max-height:220px;max-width:100%;object-fit:contain;border-radius:var(--radius);border:1px solid var(--border)}.dq-ev video{display:block;width:100%;max-height:320px;border-radius:var(--radius);border:1px solid var(--border)}.dq-ev figure.wide{flex:1 1 100%}.dq-ev figcaption{font-size:12px;color:var(--muted-foreground)}
.dq-links{display:flex;flex-direction:column;gap:4px;font-size:12px;flex:1 1 100%}.dq-links a{color:var(--primary);overflow-wrap:anywhere}.dq-rule{font-size:13px;line-height:1.45;border-left:2px solid var(--warning);padding-left:10px}.dq-test{font-family:var(--font-mono);font-size:11px;color:var(--warning);border:1px dashed var(--warning);border-radius:var(--radius);padding:6px 10px}
.dq-copts{display:flex;flex-direction:column;gap:4px;margin:0;padding-left:18px;font-size:13px}
.dq-opts{display:flex;flex-direction:column;gap:8px}
.dq-opt{font:inherit;color:var(--foreground);text-align:left;width:100%;display:flex;gap:12px;align-items:flex-start;padding:12px 13px;border:1px solid var(--border);border-radius:var(--radius);background:none;cursor:pointer}
.dq-opt:hover:not(:disabled){background:color-mix(in srgb,var(--foreground) 5%,transparent)}.dq-opt:focus-visible{outline:2px solid var(--primary);outline-offset:2px}.dq-opt:disabled{opacity:.6;cursor:default}
.dq-opt.sel{border-color:var(--primary);background:color-mix(in srgb,var(--primary) 12%,transparent)}
.dq-radio{flex:none;width:18px;height:18px;margin-top:1px;border-radius:50%;border:2px solid color-mix(in srgb,var(--foreground) 40%,transparent)}
.dq-opt.sel .dq-radio{border-color:var(--primary);background:radial-gradient(circle,var(--primary) 0 4px,transparent 4.5px)}
.dq-opt-t{display:flex;flex-direction:column;gap:3px;min-width:0}.dq-opt .dq-l{overflow-wrap:anywhere}.dq-opt .dq-d{font-size:12.5px;line-height:1.4}
.dq-tag{align-self:flex-start;font-family:var(--font-mono);font-size:10px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:var(--primary);border:1px solid color-mix(in srgb,var(--primary) 45%,transparent);border-radius:999px;padding:1px 7px}
.dq-l{font-weight:600;font-size:14px}.dq-d{font-size:12px;color:var(--muted-foreground)}
.dq textarea{width:100%;font:inherit;font-size:14px;background:var(--background);color:var(--foreground);border:1px solid var(--border);border-radius:var(--radius);padding:10px;resize:vertical;min-height:44px}
.dq-tabs{display:flex;flex-wrap:nowrap;gap:4px;overflow-x:auto}.dq-tab{font:inherit;font-size:12px;font-weight:600;background:none;border:1px solid var(--border);color:var(--muted-foreground);border-radius:999px;padding:6px 10px;min-height:34px;white-space:nowrap;flex:0 0 auto;cursor:pointer}.dq-tab-n{margin-left:4px;font-family:var(--font-mono);font-size:11px;font-weight:500}
.dq-tab.on{background:var(--primary);border-color:var(--primary);color:var(--primary-foreground)}.dq-focus{outline:2px solid var(--primary);outline-offset:2px}
.dq-row{border-bottom:1px solid var(--border);padding:10px 0;display:flex;flex-direction:column;gap:4px}.dq-row:last-child{border-bottom:0}
.dq-meta{font-family:var(--font-mono);font-size:11px;color:var(--muted-foreground)}
.dq-pill,.dq-btn,.dq-reload,.dq-go{font:inherit;font-size:13px;font-weight:500;line-height:1.2;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:40px;padding:8px 18px;border-radius:999px;border:1px solid color-mix(in srgb,var(--foreground) 35%,transparent);background:color-mix(in srgb,var(--foreground) 6%,transparent);color:var(--foreground);text-decoration:none;cursor:pointer}
.dq-pill:hover,.dq-btn:hover:not(:disabled),.dq-reload:hover{background:color-mix(in srgb,var(--foreground) 13%,transparent)}.dq-pill:focus-visible,.dq-btn:focus-visible,.dq-reload:focus-visible,.dq-go:focus-visible,.dq-tab:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
.dq-btn.rec,.dq-pill.rec,.dq-go{background:var(--primary);border-color:var(--primary);color:var(--primary-foreground)}.dq-btn.rec:hover:not(:disabled),.dq-go:hover:not(:disabled){background:color-mix(in srgb,var(--primary) 88%,var(--foreground))}
.dq-go{font-size:15px;font-weight:600;min-height:48px;padding:12px 22px}.dq-confirm{width:100%;text-align:center;overflow-wrap:anywhere}.dq-confirm.dq-none{background:none;border-color:var(--border);color:var(--muted-foreground)}.dq-btn:disabled,.dq-go:disabled{opacity:.5;cursor:default}.dq-card>.dq-pill{align-self:flex-start}
.dq-actions>.dq-btn,.dq-actions>.dq-pill,.dq-snz>.dq-btn{display:inline-block;height:34px;min-height:0;line-height:32px;padding:0 14px;font-size:12px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;min-width:0;text-align:center;vertical-align:middle}
.dq-actions>.dq-sec:not(.rec):not(.dq-snooze):not(.dq-more){border-color:transparent;background:none;color:var(--muted-foreground);padding:0 8px}.dq-actions>.dq-sec:not(.rec):hover:not(:disabled){background:color-mix(in srgb,var(--foreground) 8%,transparent);color:var(--foreground)}
.dq-actions>.dq-snooze,.dq-actions>.dq-more{border-color:var(--border);background:none}.dq-actions>.dq-snooze{border-radius:999px 0 0 999px;padding:0 10px 0 12px}
.dq-actions>.dq-more{padding:0 9px;margin-left:-5px;border-radius:0 999px 999px 0}
.dq-actions>a.dq-sec:last-child{margin-left:auto}
.dq-snz{display:flex;flex-direction:column;gap:6px}.dq-snz>.dq-btn{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;border-radius:var(--radius);text-align:left}
.dq-when{color:var(--muted-foreground);font-variant-numeric:tabular-nums}
.dq-snz-own{display:flex;align-items:center;gap:8px}.dq-snz-own input{flex:1 1 auto;min-width:0;height:34px;font:inherit;font-size:12px;background:var(--background);color:var(--foreground);border:1px solid var(--border);border-radius:var(--radius);padding:0 10px;color-scheme:dark light}
.dq-snz-own>.dq-btn{flex:none;height:34px;min-height:0;padding:0 14px;font-size:12px}
@media(pointer:coarse){.dq-actions>.dq-btn,.dq-actions>.dq-pill,.dq-snz>.dq-btn,.dq-snz-own>.dq-btn,.dq-snz-own input{height:40px;line-height:38px}}
.dq-actions{display:flex;flex-wrap:wrap;align-items:center;gap:4px;border-top:1px solid var(--border);margin-top:2px;padding-top:12px}
.dq-dir{display:flex;flex-direction:column;gap:8px}
.dq-offer{display:flex;flex-direction:column;gap:8px}.dq-save{display:flex;align-items:flex-start;gap:8px;font-size:13px;min-height:32px}.dq-save input{margin-top:2px;width:18px;height:18px;accent-color:var(--warning)}.dq-offer-more{display:flex;flex-direction:column;gap:8px}.dq-scope{font:inherit;font-size:14px;background:var(--background);color:var(--foreground);border:1px solid var(--border);border-radius:var(--radius);padding:8px;min-height:44px;max-width:100%}
.dq-risk-chip{align-self:flex-start;font-family:var(--font-mono);font-size:11px;font-weight:700;color:var(--destructive);border:1px solid color-mix(in srgb,var(--destructive) 50%,transparent);border-radius:999px;padding:2px 9px}
.dq-risk{display:flex;flex-direction:column;gap:6px;border:1px solid var(--border);border-radius:var(--radius);padding:10px}.dq-risk.flagged{border-color:var(--destructive)}
.dq-radar{width:100%;max-width:300px;height:auto;align-self:center;overflow:visible}.dq-radar .ring,.dq-radar .axis{fill:none;stroke:var(--border);stroke-width:1}
.dq-radar .shape{fill:color-mix(in srgb,var(--primary) 12%,transparent);stroke:var(--primary);stroke-width:1.5}.dq-radar .rlbl{fill:var(--muted-foreground);font-size:12px;font-family:var(--font-sans)}
.dq-radar .hit{fill:transparent}.dq-radar .rdot{cursor:pointer;outline:none}.dq-radar .dotfill{stroke:var(--card);stroke-width:2}
.dq-radar .lv-low .dotfill{fill:var(--success)}.dq-radar .lv-medium .dotfill{fill:var(--warning)}.dq-radar .lv-high .dotfill{fill:var(--destructive)}.dq-radar .rdot.on .dotfill,.dq-radar .rdot:focus-visible .dotfill{stroke:var(--foreground);stroke-width:2.5}
.dq-rec{display:flex;flex-direction:column;gap:3px;font-size:13px;border-left:3px solid var(--primary);padding:6px 10px;background:color-mix(in srgb,var(--foreground) 4%,transparent);border-radius:4px}.dq-rec b{font-size:15px}
.dq-rec.rec-approve{border-left-color:var(--success)}.dq-rec.rec-reject{border-left-color:var(--destructive)}.dq-rec.rec-modify{border-left-color:var(--warning)}.dq-rec-why{color:var(--muted-foreground)}
.dq-risk-note{font-size:13px;line-height:1.45;color:var(--muted-foreground)}.dq-risk-list summary{cursor:pointer;font-size:12px;color:var(--muted-foreground)}.dq-risk-list ul{margin:6px 0 0;padding-left:18px;font-size:12.5px;display:flex;flex-direction:column;gap:4px}
.dq-risk-list .lvl{font-family:var(--font-mono);font-size:11px}.dq-risk-list .lv-high .lvl{color:var(--destructive)}.dq-risk-list .lv-medium .lvl{color:var(--warning)}.dq-risk-list .lv-low .lvl{color:var(--success)}.dq-risk-list .why{display:block}
.dq-trade{overflow-x:auto}.dq-trade table{border-collapse:collapse;font-size:12.5px;min-width:100%}.dq-trade th,.dq-trade td{padding:5px 6px;border-bottom:1px solid var(--border);text-align:left;vertical-align:top}
.dq-trade thead th{font-family:var(--font-mono);font-size:10.5px;color:var(--muted-foreground);font-weight:500;white-space:nowrap}.dq-trade tbody th{font-weight:600;min-width:7em}.dq-trade td{white-space:nowrap;font-family:var(--font-mono);font-size:11.5px}
@media(max-width:520px){.dq-trade thead th{white-space:normal}.dq-trade .tw{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}}
.dq-trade .tv-high{color:var(--success)}.dq-trade .tv-medium{color:var(--warning)}.dq-trade .tv-low{color:var(--muted-foreground)}.dq-trade .rec-row th{color:var(--primary)}.dq-trade .dq-tag{display:inline-block;margin-top:2px}
.dq-msg{font-size:13px}.dq-expired{color:var(--warning);font-weight:600}.dq-ok{color:var(--success)}.dq-bad{color:var(--destructive)}.dq-empty{color:var(--muted-foreground);font-size:14px;padding:12px 0}.dq-away{color:var(--muted-foreground)}`;
	const healthCss = `.dq-health{padding:0;border:1px solid var(--border);border-radius:10px;background:var(--card);font-size:13px;--health-tone:var(--success)}
.dq-health-summary{list-style:none;cursor:pointer;padding:10px 12px;display:grid;grid-template-columns:auto auto minmax(0,1fr) auto;align-items:center;gap:6px 10px}.dq-health-summary::-webkit-details-marker{display:none}.dq-health-summary:focus-visible{outline:2px solid var(--primary);outline-offset:2px;border-radius:10px}.dq-health-chevron{font-size:14px;color:var(--muted-foreground);transition:transform .15s}.dq-health[open]>.dq-health-summary .dq-health-chevron{transform:rotate(90deg)}.dq-health[open]>.dq-health-summary{border-bottom:1px solid var(--border)}
.dq-health-mini{display:flex;align-items:center;justify-content:flex-end;gap:8px;font-family:var(--font-mono);font-size:11px;white-space:nowrap}.dq-health-mini-track{width:54px;height:4px;background:var(--muted);border-radius:9px;overflow:hidden}.dq-health-mini-fill{height:100%;background:var(--health-tone)}.dq-health-brief{grid-column:1/-1;display:flex;align-items:center;gap:4px 12px;flex-wrap:wrap;font-size:11px;color:var(--muted-foreground)}.dq-health-brief .dq-health-age{margin-left:auto}.dq-health>:not(summary){margin-left:12px;margin-right:12px}.dq-health>.dq-health-evidence{margin-bottom:10px}@media(max-width:380px){.dq-health-mini-track{display:none}.dq-health-summary{gap:6px}.dq-health-brief{gap:4px 8px}}
.dq-health-top,.dq-health-context{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}.dq-health-name{font-weight:600;font-size:14px}.dq-health-age{font-size:11px;color:var(--muted-foreground)}
.dq-health-badge{display:inline-flex;align-items:center;gap:6px;padding:4px 9px;border-radius:999px;font-size:11px;font-weight:700;color:var(--health-tone);background:color-mix(in srgb,var(--health-tone) 12%,transparent)}
.dq-health-dot{width:6px;height:6px;border-radius:50%;background:currentColor}.dq-health-context{margin-top:16px;color:var(--muted-foreground);font-size:12px}.dq-health-value{color:var(--foreground);font-family:var(--font-mono);font-size:13px}
.dq-health-track{height:7px;background:var(--muted);border-radius:99px;margin:8px 0;position:relative;overflow:hidden}.dq-health-fill{height:100%;background:var(--health-tone);border-radius:99px}.dq-health-mark{position:absolute;top:0;height:100%;border-left:2px solid var(--foreground);opacity:.6}
.dq-health-scale{display:flex;justify-content:space-between;color:var(--muted-foreground);font-size:10px;gap:12px}.dq-health-signals{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin-top:16px}.dq-health-signal{background:var(--muted);border-radius:8px;padding:10px;min-width:0}.dq-health-signal strong{display:block;font-family:var(--font-mono);font-size:16px;color:var(--foreground);margin:4px 0}.dq-health-label{font-size:11px;color:var(--muted-foreground)}.dq-health-note{font-size:10px;color:var(--muted-foreground);line-height:1.4}.dq-health-evidence{margin-top:12px;font-size:11px;color:var(--muted-foreground)}.dq-health-evidence summary{cursor:pointer;padding:4px 0}.dq-health-evidence pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;line-height:1.6}.dq-health-warning{margin-top:10px;color:var(--warning);font-size:12px}`;
	const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
	function paintHealth(root, h, limits, ov) {
		const expanded = root.querySelector(".dq-health-evidence")?.open;
		root.style.setProperty("--health-tone", !h || h.unknown?.length || h.verdict === "WATCH" || h.verdict === "COMPACT" ? "var(--warning)" : h.verdict === "HAND OFF" ? "var(--destructive)" : "var(--success)");
		const minutes = h ? Math.max(0, Math.floor((Date.now() - Date.parse(h.at)) / 60000)) : NaN;
		const stale = !Number.isFinite(minutes) || minutes > 120;
		const top = el("summary", "dq-health-summary");
		const name = el("span", "dq-health-name", "Steward");
		const badge = el("span", "dq-health-badge", !h ? "AWAITING DATA" : stale ? "STALE" : h.unknown?.length ? "LIMITED DATA" : h.verdict);
		badge.append(el("span", "dq-health-dot"));
		const age = el("div", "dq-health-age", !h ? "First check pending" : !Number.isFinite(minutes) ? "Check time unavailable" : minutes < 1 ? "Checked just now" : `Checked ${minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h`} ago`);
		age.setAttribute("title", h?.at ?? "");
		const short = (v) => Number.isFinite(v) ? `${Math.round(v / 1000)}k` : "—";
		const mini = el("span", "dq-health-mini", h && Number.isFinite(h.tokens) ? `${short(h.tokens)}${limits?.compactContext ? ` / ${short(limits.compactContext)}` : " tokens"}` : "—");
		mini.setAttribute("title", "Context tokens / compaction threshold");
		if (Number.isFinite(h?.tokens) && limits?.compactContext > 0) {
			const track = el("span", "dq-health-mini-track"), fill = el("span", "dq-health-mini-fill");
			track.setAttribute("aria-hidden", "true"); fill.style.display = "block"; fill.style.width = `${Math.max(0, Math.min(100, h.tokens / limits.compactContext * 100))}%`; track.append(fill); mini.append(track);
		}
		const brief = el("span", "dq-health-brief");
		// Why a read count is missing: the session's first turn is still running (nothing completed to count yet), or this Steward's provider keeps no
		// transcript of its own to read (thread reads are counted there, its own are not). Anything else is simply not measured.
		const cover = h?.readingCoverage, firstTurn = Boolean(cover && !cover.self && !cover.threads && h.contextPending && h.completedTurn == null);
		const missing = (own) => firstTurn ? ["waiting", "for the first turn to end"] : own && cover.threads ? ["n/a", "not available on this provider"] : ["not measured", "since compaction"];
		const reads = (key, n) => cover ? (cover[key] ? [n, "since compaction"] : missing(key === "self")) : [h?.tokens == null ? "not measured" : n, "since compaction"];
		const [selfReads, selfNote] = reads("self", h?.selfReads), [threadRereads, threadNote] = reads("threads", h?.threadRereads);
		if (h) { brief.append(el("span", "", `Slips ${h.replies ? `${h.breaks}/${h.replies}` : "—"}`), el("span", "", `Reads ${selfReads} self · ${threadRereads} repeat`)); }
		brief.append(age);
		top.append(name, badge, mini, el("span", "dq-health-chevron", "›"), brief); root.replaceChildren(top);
		if (!h) return;
		if (stale) { root.style.setProperty?.("--health-tone", "var(--warning)"); root.append(el("div", "dq-health-warning", `Last known status: ${h.verdict}. Waiting for a fresh check.`)); }
		const known = Number.isFinite(h.tokens), hard = limits?.compactContext;
		const context = el("div", "dq-health-context", h.contextMidTurn ? "Context this turn" : h.contextPending ? "Last measured context" : "Context used");
		context.append(el("span", "dq-health-value", known ? `${short(h.tokens)}${hard ? ` / ${short(hard)}` : " tokens"}` : h.contextPending ? "After this turn" : "Unavailable")); root.append(context);
		if (known && hard > 0) {
			const track = el("div", "dq-health-track");
			track.setAttribute("role", "meter"); track.setAttribute("aria-label", "Context tokens"); track.setAttribute("aria-valuemin", "0"); track.setAttribute("aria-valuemax", String(hard)); track.setAttribute("aria-valuenow", String(Math.min(hard, h.tokens))); track.setAttribute("aria-valuetext", `${h.tokens.toLocaleString()} tokens; compact at ${hard.toLocaleString()}`);
			const fill = el("div", "dq-health-fill"); fill.style.width = `${Math.max(0, Math.min(100, h.tokens / hard * 100))}%`; track.append(fill);
			if (limits.context > 0) { const mark = el("span", "dq-health-mark"); mark.style.left = `${Math.min(100, limits.context / hard * 100)}%`; track.append(mark); }
			root.append(track);
			const scale = el("div", "dq-health-scale", `${short(limits.context)} watch threshold`); scale.append(el("span", "", `${short(hard)} compact at`)); root.append(scale);
		}
		const signals = el("div", "dq-health-signals");
		for (const [label, value, note, elevated] of [
			["Format slips", h.replies ? `${h.breaks} / ${h.replies}` : "—", h.replies ? (h.replySessions > 1 ? `recent replies · ${h.replySessions} sessions` : "recent replies") : "No reply samples", h.elevated?.includes("format")],
			["Self reads", selfReads, selfNote, limits && selfReads >= limits.selfReads],
			["Repeat reads", threadRereads, threadNote, limits && threadRereads >= limits.threadRereads],
		]) { const tile = el("div", "dq-health-signal"); tile.append(el("span", "dq-health-label", label), el("strong", "", value), el("span", "dq-health-note", elevated ? "↑ Above threshold" : note)); signals.append(tile); }
		root.append(signals);
		// Which session was measured and how long ago it began, so a reading of a session that is over, or one only minutes old, shows.
		if (h.session) { const began = Date.parse(h.sessionStart), mins = Number.isFinite(began) ? Math.max(0, Math.floor((Date.now() - began) / 60000)) : NaN; const note = el("div", "dq-health-note", `Measured session ${h.session.split(":").pop().slice(0, 8)}${Number.isFinite(mins) ? ` · began ${mins < 1 ? "just now" : mins < 60 ? `${mins}m ago` : `${Math.floor(mins / 60)}h ago`}` : ""}`); note.setAttribute("title", h.session); root.append(note); }
		if (ov) { const o = el("div", "dq-health-context", "Overhead (24 h)"); o.append(el("span", "dq-health-value", ov.line)); root.append(o); for (const c of ov.crossed || []) root.append(el("div", "dq-health-warning", `Over threshold: ${c}`)); if (ov.open) root.append(el("div", "dq-health-note", `Investigation ${ov.open} is open.`)); for (const u of ov.unavailable || []) root.append(el("div", "dq-health-note", `Unavailable: ${u}`)); }
		if (h.unknown?.length) root.append(el("div", "dq-health-warning", "Some measurements are unavailable."));
		// The check's own time, as the full page's health line shows it; the summary above gives it as an age.
		const details = el("details", "dq-health-evidence"); details.open = Boolean(expanded); details.append(el("summary", "", "Measurement details"), el("div", "dq-health-age", `Checked at ${h.at}`), el("pre", "", h.report)); root.append(details);
	}
	const style = el("style"); style.textContent = css + healthCss; document.head.append(style);
	const root = document.getElementById("dq") || document.body.appendChild(el("div"));
	// The Decisions view is a tall pane. The shell that loads this script gives its root a minimum height, but a shell written by hand may not,
	// and a frame with no height reads as a thin strip. So the view sets it on its own root and on the body when it mounts, whatever the shell said.
	if (DASH) { root.style.minHeight = MIN_HEIGHT; try { document.body.style.minHeight = MIN_HEIGHT; } catch { /* a page with no body keeps the root's height */ } }
	const wrap = el("div", "dq");
	const head = el("div", "dq-head", "Decisions ");
	const count = el("span", "dq-count", "…");
	const reload = el("button", "dq-reload", "Refresh"); reload.type = "button";
	const list = el("div");
	// The full page's test-mode bar: a queue of fixture data says so here too.
	const testBar = el("div", "dq-test", "TEST MODE: fixture data. No wake is sent and no question card is touched."); testBar.style.display = "none";
	const testMode = (q) => { testBar.style.display = q?.testMode ? "" : "none"; };
// How many cards still wait, so a tap that settles one updates the count at once; `refresh` re-reads the queue (the Decisions view sets it).
let remaining = 0;
let refresh = () => {};
head.append(count, reload); wrap.append(head, testBar, list); root.replaceChildren(wrap);

	const plainHealth = el("details", "dq-health");
	async function load() {
		list.replaceChildren(el("div", "dq-empty", "Loading the queue…"));
		if (ITEM) return loadOne();
		try {
			const q = await (await authFetch(`${BASE}/api/queue`, { cache: "no-store" })).json();
			testMode(q);
			// The Steward's health, as the full page's header shows it.
			if (!plainHealth.parent) wrap.insertBefore(plainHealth, list);
			paintHealth(plainHealth, q.health, q.healthLimits, q.overhead);
			// The questions, then the cards waiting in other threads, as the full page lists them.
			const items = [...(q.items || []), ...(q.cards || []).map(fromCard)];
			const later = q.snoozed || [];
			remaining = items.length;
			count.textContent = `${items.length} waiting`;
			const box = el("div"); box.style.cssText = "display:flex;flex-direction:column;gap:12px";
			if (!items.length) box.append(el("div", "dq-empty", "Nothing waiting. The queue is clear."));
			for (const it of items) box.append(card(it));
			// What the full page shows below the queue: the questions put off until later, each with when it returns and its one-tap actions.
			if (later.length) box.append(el("div", "dq-meta", `SNOOZED · ${later.length}`));
			for (const s of later) { const k = snoozedCard(s); k.update(s); box.append(k.node); }
			list.replaceChildren(box);
		} catch (e) {
			count.textContent = "?";
			list.replaceChildren(el("div", "dq-msg dq-bad", `Could not reach the queue: ${e?.message ?? e}`));
		}
	}

	async function loadOne() {
		head.firstChild.textContent = "Decision ";
		try {
			// An inline frame may not read one item on its own, so it finds this one in the open queue, then in the recent answers.
			const q = await (await authFetch(`${BASE}/api/queue`, { cache: "no-store" })).json();
			testMode(q);
			const it = [...(q.items || []), ...(q.ideas || []), ...(q.reviews || [])].find((x) => x.id === ITEM);
			if (it) { count.textContent = "open"; list.replaceChildren(card(it)); return; }
			// A snoozed question is not answered and not on the active list: say when it returns. The Decisions view's Snoozed tab brings it back in place; this one-question view links to the full page.
			const later = (q.snoozed || []).find((x) => x.id === ITEM);
			if (later) {
				count.textContent = "snoozed";
				const c = el("div", "dq-card");
				c.append(el("div", `dq-kind ${later.kind}`, KIND[later.kind] || later.kind), metaOf(later), el("div", "dq-title", later.title), el("div", "dq-msg dq-away", `Snoozed. It returns ${returnsAt(later.snooze.until)}.`));
				const msg = el("div", "dq-msg");
				c.append(msg, snoozedRow(later, msg));
				list.replaceChildren(c);
				return;
			}
			const done = (await (await authFetch(`${BASE}/api/recent`, { cache: "no-store" })).json()).items || [];
			const was = done.find((x) => x.id === ITEM);
			if (!was) { count.textContent = "?"; list.replaceChildren(el("div", "dq-msg dq-bad", `No such question: ${ITEM}`)); return; }
			count.textContent = was.status === "dismissed" ? "dismissed" : "answered";
			const c = el("div", "dq-card");
			c.append(el("div", `dq-kind ${was.kind}`, KIND[was.kind] || was.kind), el("div", "dq-title", was.title));
			const how = was.status === "answered-on-card" ? "Answered on its question card in T3." : was.status === "dismissed" ? `Dismissed${was.dismissal?.note ? ` (${was.dismissal.note})` : ""}. Nothing was answered.` : `Answered: ${was.answer?.label ?? ""}${was.answer?.note ? ` (${was.answer.note})` : ""}.`;
			c.append(el("div", "dq-msg dq-ok", how));
			list.replaceChildren(c);
		} catch (e) {
			count.textContent = "?";
			list.replaceChildren(el("div", "dq-msg dq-bad", `Could not reach the queue: ${e?.message ?? e}`));
		}
	}

	// Keep this grammar in step with app.js. A span consumes its contents as literal text.
	const inlineMarkers = /(?<!\*)\*\*(?!\*)([^\r\n]*?)(?<!\*)\*\*(?!\*)|(?<!\x60)\x60(?!\x60)([^\x60\r\n]+)\x60(?!\x60)/g;
	const plainLabel = (text) => text.replace(inlineMarkers, (raw, bold, code) => bold?.trim() || code?.trim() ? bold ?? code : raw);
	function inlineText(node, text) {
		let at = 0;
		for (const match of text.matchAll(inlineMarkers)) {
			const [raw, bold, code] = match;
			const start = match.index;
			if (start > at) node.append(el("span", "", text.slice(at, start)));
			node.append(bold?.trim() ? el("strong", "", bold) : code?.trim() ? el("code", "", code) : el("span", "", raw));
			at = start + raw.length;
		}
		if (!at) node.textContent = text;
		else if (at < text.length) node.append(el("span", "", text.slice(at)));
		return node;
	}

	function technicalDetails(text) {
		const node = el("details", "dq-details");
		node.append(el("summary", "", "Details"), el("pre", "", text));
		return node;
	}

	// No newline: one block. Otherwise runs of "- " or "• " lines become one list; other lines are paragraphs.
	function context(text) {
		const s = String(text);
		const box = el("div", "dq-ctx");
		if (!s.includes("\n")) return inlineText(box, s);
		let ul = null;
		for (const raw of s.split("\n")) {
			const line = raw.replace(/\r$/, "");
			const b = /^(?:- |• )(.*)$/.exec(line);
			if (b) { if (!ul) { ul = el("ul"); box.append(ul); } ul.append(inlineText(el("li"), b[1])); continue; }
			ul = null;
			if (line.trim()) box.append(inlineText(el("p"), line));
		}
		return box;
	}

	// When a snoozed question returns, in this device's own time zone.
	const returnsAt = (iso) => { const d = new Date(iso); return isNaN(d) ? "later" : d.toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); };
	// A link out of this view to one of the page's own addresses. T3 Code's web and desktop clients show this view in a sandboxed frame that opens only an
	// http(s) link (it hands it to the app's browser), so that is what a frame gets. NO DEAD ENDS: every link this view shows must open something that works
	// in a browser holding nothing but the address (a phone's in-app browser has no cookie of ours), so it links only to what the view key opens by `?k=`, with one
	// exception that says so beside it (confirmLink, the Rulings tab):
	// the thread (`/open`, here) and an evidence file (evidence()). Never the queue page or an item: the weak view key cannot sign a browser in, and they
	// would show "This page needs its link" (src/web/inline-links.test.ts follows every link this view renders and fails on that page).
	const linkOut = (text, path, cls = "dq-pill dq-sec", query = kq) => { const a = el("a", cls, text); a.href = `${BASE}${path}${query}`; a.target = "_blank"; a.rel = "noopener"; return a; };
	// T3 Code's phone app shows this view as the top document of its own web view, not in a frame, and hands any link that is not http(s)
	// to the phone's OS, which opens the app's own link (t3code://threads/…) in the app itself: the thread opens in place, no browser.
	// So the top document links straight to the app link the server made; a frame (T3's web and desktop clients) uses /open.
	const TOP = (() => { try { return window.parent === window; } catch { return false; } })();
	// The app link's shape, as the server checks it (src/web/thread-links.ts isAppLink): a lowercase scheme no browser runs or loads, then
	// only unreserved characters, ":", "/" and percent escapes. Anything else never becomes an href.
	const APP_LINK = /^(?!(?:javascript|vbscript|data|file|blob|about|filesystem|https?|wss?|ftp):)[a-z][a-z0-9+.-]{0,31}:\/\/[A-Za-z0-9._~:%/-]{1,1024}$/;
	// The thread's own link: the app link in T3's phone app; else the page's /open route, which sends the device on (src/web/thread-links.ts).
	// No target: an app link is a navigation the app's web view hands to the OS, and a new window would drop it.
	// It carries the key the server made for that one thread, not the view key: a browser keeps the address in its history.
	const threadLink = (x, cls = "dq-pill dq-sec") => {
		if (TOP && typeof x?.app === "string" && APP_LINK.test(x.app)) { const a = el("a", cls, "Open the thread"); a.href = x.app; return a; }
		return typeof x?.open === "string" && /^\/open\/[^/?#]+\/[^/?#]+$/.test(x.open) ? linkOut("Open the thread", x.open, cls, typeof x.openKey === "string" ? `?k=${encodeURIComponent(x.openKey)}` : kq) : null;
	};

	// Un-snooze in place: one tap, the view key's own write (src/web/view-key.ts), then the queue is read again. `tell` shows what happened.
	const unsnoozeBtn = (it, tell) => {
		const b = btn("Un-snooze", "dq-sec", async () => {
			b.disabled = true; tell("", "Sending…");
			try {
				const r = await postItem(it.id, "unsnooze", {});
				if (r.ok) { tell("dq-ok", "Back on the waiting list."); b.remove(); refresh(); return; }
				tell("dq-bad", r.b.error || `HTTP ${r.status}`);
			} catch (e) { tell("dq-bad", `Could not send: ${e?.message ?? e}`); }
			b.disabled = false;
		});
		return b;
	};
	// A snoozed question shown on its own: Un-snooze in place, and the thread link.
	const snoozedRow = (it, msg) => {
		const row = el("div", "dq-actions");
		const own = threadLink(it);
		row.append(unsnoozeBtn(it, (cls, text) => { msg.className = `dq-msg ${cls}`.trim(); msg.textContent = text; }), ...(own ? [own] : []));
		return row;
	};

	// The POSTs this view makes: one of the view key's writes (src/web/view-key.ts), on one item or one question card. Its reply is { ok, status, b }
	// with b the JSON body, or {}.
	async function post(path, body) {
		const r = await authFetch(`${BASE}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-decision-queue": "1" }, body: JSON.stringify(body) });
		let b = {};
		// EMPTY_CATCH_OK: the body only adds detail; r.ok and r.status already say whether it was recorded.
		try { b = await r.json(); } catch { b = {}; }
		return { ok: r.ok, status: r.status, b };
	}
	const postItem = (id, action, body) => post(`/api/items/${encodeURIComponent(id)}/${action}`, body);

	// One tap on Snooze puts the question off for this long (Nathan's choice). It comes back by itself and is shown again if urgent.
	const SNOOZE_TAP_MS = 3600000;
	// The other times the full page offers (app.js snoozeChoices), worked out the same way in this device's time zone; the server gets an absolute time.
	// Later today is 18:00, or 3 hours on when 18:00 is under an hour away, and is left out when that would be tomorrow. Tomorrow morning and next week
	// (the coming Monday) are 09:00. "1 hour" is the Snooze button itself.
	function snoozeChoices(now) {
		const at = (days, hour) => { const d = new Date(now.getTime()); d.setDate(d.getDate() + days); d.setHours(hour, 0, 0, 0); return d; };
		const evening = at(0, 18);
		const later = evening.getTime() - now.getTime() >= 3600000 ? evening : new Date(now.getTime() + 3 * 3600000);
		return [
			...(later.getDate() === now.getDate() ? [{ label: "Later today", at: later }] : []),
			{ label: "Tomorrow morning", at: at(1, 9) },
			{ label: "Next week", at: at((8 - now.getDay()) % 7 || 7, 9) },
		];
	}
	const btn = (text, cls, onTap) => { const b = el("button", `dq-btn${cls ? ` ${cls}` : ""}`, text); b.type = "button"; b.addEventListener("click", onTap); return b; };

	// A question's options, as one choice list (Nathan, 2026-11-17: "Pick, then confirm"). Each option is a row with its label and its detail in full, so
	// nothing is cut short and nothing is said twice; the recommended one is tagged and starts chosen. Picking a row sends nothing. The one filled button
	// under the list names the chosen option, and its tap is the one request (`answer(i, option)`). With no recommendation nothing starts chosen, and the
	// button asks for a pick. `taps` are what a send in flight disables; `remove` takes the list and its button off the card once it is answered.
	function picker(options, rec, answer, tell) {
		const group = el("div", "dq-opts"); group.setAttribute("role", "radiogroup"); group.setAttribute("aria-label", "Options");
		const go = el("button", "dq-go dq-confirm"); go.type = "button";
		let chosen = Number.isInteger(rec) && options[rec] ? rec : -1;
		const rows = options.map((o, i) => {
			const r = el("button", "dq-opt"); r.type = "button"; r.setAttribute("role", "radio");
			const t = el("span", "dq-opt-t");
			if (i === rec) t.append(el("span", "dq-tag", "Recommended"));
			t.append(inlineText(el("span", "dq-l"), o.label));
			if (o.detail) t.append(inlineText(el("span", "dq-d"), o.detail));
			r.append(el("span", "dq-radio"), t);
			r.addEventListener("click", () => { chosen = i; paint(); });
			group.append(r);
			return r;
		});
		function paint() {
			rows.forEach((r, i) => { r.classList.toggle("sel", i === chosen); r.setAttribute("aria-checked", String(i === chosen)); });
			go.textContent = chosen < 0 ? "Pick an option" : plainLabel(options[chosen].label);
			go.classList.toggle("dq-none", chosen < 0);
			go.setAttribute("aria-label", chosen < 0 ? "Pick an option first" : `Answer: ${plainLabel(options[chosen].label)}`);
		}
		go.addEventListener("click", () => (chosen < 0 ? tell("dq-bad", "Pick an option first.") : answer(chosen, options[chosen])));
		paint();
		return { nodes: [group, go], taps: [...rows, go], remove: () => { group.remove(); go.remove(); }, chosen: () => chosen, choose: (i) => { if (options[i]) { chosen = i; paint(); } } };
	}
	// When a snooze choice returns, as its row shows it: the time today, else the day and time.
	const snoozeWhen = (d) => d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : d.toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
	// A datetime-local input's own value format, in this device's time zone: a custom time starts filled in, never a blank box.
	const localInput = (d) => { const p = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };

	// What a card offers. A question's options come first, as the choice list and its answer button (picker). Then one quiet row (dq-actions) of the
	// actions every card has (class dq-sec): Snooze, which is one tap for an hour, with ▾ joined to it for the other times; Dismiss; Direction; then the
	// thread link. Each of those is one tap, one request, no page change. Direction needs a note, so it opens a field in the same card and Send is the one
	// tap after it. Every kind gets Dismiss (Nathan, 2026-11-15 #68). A secret and a card pointer are answered in their own thread: they get Snooze, Dismiss
	// and the thread link, and never Direction. The card then says what happened (answered, snoozed, dismissed), or the error shows on it and the buttons come back.
	// The offer to save the answer as a standing ruling, as the full page makes it: a box to tick, the wording, and who it binds. It is saved only when
	// ticked, and only with the answer it rides on. This view's key is copied into the thread, so what it saves is a proposal at the wording and scope
	// picked here, Everywhere included: it binds no one until the full page's Confirm (src/web/app-answer.ts, src/core/ops/rulings-scope.ts).
	function rulingOffer(it) {
		const box = el("div", "dq-rule dq-offer");
		const lab = el("label", "dq-save");
		const tick = el("input", "dq-tick"); tick.type = "checkbox"; tick.setAttribute("aria-label", "Save as a ruling");
		lab.append(tick, el("span", "", it.proposedRuling ? `Save as a ruling: “${it.proposedRuling}”` : "Save a ruling with this answer"));
		const more = el("div", "dq-offer-more"); more.style.display = "none";
		const words = el("textarea", "dq-wording"); words.rows = 2; words.value = it.proposedRuling || ""; words.placeholder = "What the ruling decides"; words.setAttribute("aria-label", "Ruling wording");
		const sel = el("select", "dq-scope"); sel.setAttribute("aria-label", "Who the ruling binds");
		const can = [];
		const opt = (v, text, off) => { const o = el("option", "", text); o.value = v; o.disabled = Boolean(off); sel.append(o); if (!off) can.push(v); };
		opt("steward", "Applies to: Steward only");
		if (it.repo) opt(`repo:${it.repo}`, `Applies to: this repo (${it.repo})`);
		const p = it.proposedScope;
		if (p && p.startsWith("repo:") && p !== `repo:${it.repo}`) opt(p, `Applies to: ${p.slice(5)}`);
		opt("everywhere", "Applies to: everywhere, every agent");
		sel.value = can.includes(p) ? p : "steward";
		more.append(words, sel, el("div", "dq-meta", "Saved from here as a proposal: it binds no one until you confirm it on the full page."));
		tick.addEventListener("change", () => { more.style.display = tick.checked ? "" : "none"; });
		box.append(lab, more);
		const lock = (on) => { tick.disabled = on; words.disabled = on; sel.disabled = on; };
		const body = () => tick.checked ? { saveRuling: true, rulingWording: words.value.trim() || undefined, rulingScope: sel.value } : {};
		// What is set on it now, and putting that back on a card drawn again (a revised declaration redraws the card).
		const read = () => ({ on: tick.checked, wording: words.value, scope: sel.value });
		const apply = (s) => { tick.checked = s.on; more.style.display = s.on ? "" : "none"; words.value = s.wording; if (can.includes(s.scope)) sel.value = s.scope; };
		return { node: box, body, lock, read, apply };
	}

	function panel(it, c, settles) {
		const msg = el("div", "dq-msg");
		const row = el("div", "dq-actions");
		const dir = el("div", "dq-dir"); dir.style.display = "none";
		// The other snooze times, opened by the small control beside Snooze: each is one tap, and Custom takes a time of your own.
		const more = el("div", "dq-snz"); more.style.display = "none"; more.setAttribute("role", "group"); more.setAttribute("aria-label", "Snooze until");
		const note = el("textarea"); note.placeholder = "Direction for the thread (no option chosen)"; note.rows = 2; note.setAttribute("aria-label", "Direction for the thread");
		const sendDir = el("button", "dq-go", "Send direction"); sendDir.type = "button";
		dir.append(note, sendDir);
		const taps = [];
		let sending = false;
		const offer = settles && it.options?.length ? rulingOffer(it) : null;
		const lock = (on) => { sending = on; note.disabled = on; sendDir.disabled = on; offer?.lock(on); for (const b of taps) b.disabled = on; };
		const tell = (cls, text) => { msg.className = `dq-msg ${cls}`.trim(); msg.textContent = text; };
		function done(text, extra, action) {
			// A snoozed card stays on screen saying so, but is replaced by a live one if the question comes back (see waiting()).
			c.dataset.answered = action === "snooze" ? "snoozed" : "1"; dir.remove(); more.remove(); pick?.remove(); offer?.node.remove();
			const own = threadLink(it);
			row.replaceChildren(...(own ? [own] : []), ...extra);
			tell("dq-ok", text);
			if (ITEM || (it.kind !== "idea" && it.kind !== "review")) {
				remaining = Math.max(0, remaining - 1);
				count.textContent = ITEM ? "done" : remaining ? `${remaining} waiting` : DASH ? "clear" : "0 waiting";
			}
			refresh();
		}
		async function send(action, body, said) {
			if (sending) return;
			lock(true); tell("", "Sending…");
			try {
				const r = await postItem(it.id, action, body);
				if (r.ok) done(said(r.b), action === "snooze" ? [unsnoozeBtn(it, tell)] : [], action);
				else { tell("dq-bad", r.b.error || `HTTP ${r.status}`); lock(false); }
			} catch (e) { tell("dq-bad", `Could not send: ${e?.message ?? e}`); lock(false); }
		}
		const answered = (o) => (r) => `Answered: ${r.choice || o.label}.${r.ruling ? ` ${r.proposed ? "Proposed" : "Saved"} ruling ${r.ruling} (${r.scope === "steward" || !r.scope ? "Steward only" : r.scope === "everywhere" ? "everywhere" : r.scope.replace(/^repo:/, "")})${r.proposed ? ": confirm it on the full page" : ""}.` : ""} ${r.to === "thread" ? "Sent to its thread." : "Recorded; the wake to the Steward is queued."}`;
		const acts = [];
		const pick = settles && it.options?.length ? picker(it.options, it.recommended, (i, o) => send("answer", { choice: i, ...(offer ? offer.body() : {}) }, answered(o)), tell) : null;
		if (pick) taps.push(...pick.taps);
		const act = (b) => { taps.push(b); acts.push(b); };
		const snoozed = (r) => `Snoozed. It returns ${returnsAt(r.until)}.`;
		const snoozeBtn = btn("Snooze 1h", "dq-sec dq-snooze", () => send("snooze", { until: new Date(Date.now() + SNOOZE_TAP_MS).toISOString() }, snoozed));
		snoozeBtn.setAttribute("aria-label", "Snooze for 1 hour");
		act(snoozeBtn);
		const moreBtn = btn("▾", "dq-sec dq-more", () => {
			const open = more.style.display === "none";
			more.style.display = open ? "" : "none"; moreBtn.setAttribute("aria-expanded", String(open));
			if (!open) return;
			const custom = el("input"); custom.type = "datetime-local"; custom.setAttribute("aria-label", "Snooze until a time of your own");
			custom.value = localInput(new Date(Date.now() + 2 * 3600000));
			const set = btn("Set", "dq-sec", () => {
				const at = new Date(custom.value);
				if (!custom.value || Number.isNaN(at.getTime()) || at.getTime() <= Date.now()) { tell("dq-bad", "Pick a time in the future."); return; }
				send("snooze", { until: at.toISOString() }, snoozed);
			});
			const choices = snoozeChoices(new Date()).map((ch) => { const b = btn(ch.label, "dq-sec", () => send("snooze", { until: ch.at.toISOString() }, snoozed)); b.append(el("span", "dq-when", snoozeWhen(ch.at))); return b; });
			for (const b of [...choices, set]) taps.push(b);
			const own = el("div", "dq-snz-own"); own.append(custom, set);
			more.replaceChildren(el("div", "dq-meta", "SNOOZE UNTIL"), ...choices, own);
		});
		moreBtn.setAttribute("aria-label", "More snooze times"); moreBtn.setAttribute("aria-expanded", "false"); moreBtn.setAttribute("title", "More snooze times");
		act(moreBtn);
		act(btn("Dismiss", "dq-sec", () => send("dismiss", {}, () => "Dismissed. It is off the queue and nothing was answered.")));
		if (settles) {
			act(btn("Direction", "dq-sec", () => { dir.style.display = dir.style.display === "none" ? "" : "none"; if (dir.style.display === "") note.focus?.(); }));
		}
		sendDir.addEventListener("click", () => {
			const text = note.value.trim();
			if (!text) { tell("dq-bad", "Write your direction first. It goes to the Steward with no option chosen."); return; }
			send("direction", { note: text }, () => "Direction sent. The Steward reads your note; no option was chosen.");
		});
		const own = threadLink(it);
		row.append(...acts, ...(own ? [own] : []));
		// What Nathan has typed and picked on this card, so a card drawn again in its place (paintActive) starts where he left it.
		c.keep = {
			busy: () => sending,
			read: () => ({ choice: pick?.chosen(), note: note.value, open: dir.style.display !== "none", offer: offer?.read() }),
			apply: (s) => {
				if (pick && s.choice >= 0) pick.choose(s.choice);
				note.value = s.note; dir.style.display = s.open ? "" : "none";
				if (offer && s.offer) offer.apply(s.offer);
			},
		};
		// The tradeoff table sits under the options, as on the full page; the offer sits between them and the answer button: it is ticked before
		// the tap that sends it.
		const [choices, go] = pick ? pick.nodes : [];
		const trade = pick ? tradeoffTable(it) : null;
		return settles
			? [...(choices ? [choices] : []), ...(trade ? [trade] : []), ...(offer ? [offer.node] : []), ...(go ? [go] : []), msg, row, more, dir]
			: [msg, row, more];
	}

	// How long ago a question was asked, worded as the full page words it (app.js agoLong).
	const ago = (iso) => { const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000)); return m < 60 ? `${m} min` : m < 48 * 60 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days`; };
	// The line under a question's kind, as the full page's crumbs and list row show it: its thread, when it was asked, what it blocks (an idea has no
	// deadline), its tag, "not now", and where the thread is when there is no link to it.
	function metaOf(it) {
		const bits = [it.thread, it.createdAt && Number.isFinite(Date.parse(it.createdAt)) ? `asked ${ago(it.createdAt)} ago` : "", it.blocks || (it.kind === "idea" || it.kind === "review" ? "no deadline" : ""), it.tag || "", it.notNowAt ? "not now" : ""];
		if (!threadLink(it)) bits.push([it.server, it.threadId].filter(Boolean).join(" · "));
		return el("div", "dq-meta", bits.filter(Boolean).join(" · "));
	}
	// A question's evidence, as the full page shows it (app.js evidenceHtml): each video and image with its caption, then its links. A file's address
	// carries the view key as ?k= (an <img> cannot send a header), and the server serves it only a file this question lists. An image opens full size in
	// a new tab. A file that does not load is replaced by a note; a link that is not http(s) is shown as text, never made an href.
	function evidence(it) {
		const ev = it.evidence || [];
		const url = (x) => `${BASE}/evidence/${encodeURIComponent(it.id)}/${encodeURIComponent(x.path)}${kq}`;
		const vids = ev.filter((x) => x.type === "video" && x.path), imgs = ev.filter((x) => x.type === "image" && x.path), links = ev.filter((x) => x.type === "link" && x.url);
		if (!vids.length && !imgs.length && !links.length) return null;
		const box = el("div", "dq-ev");
		const fig = (media, x, cls) => { const f = el("figure", cls); f.append(media); if (x.caption) f.append(el("figcaption", "", x.caption)); return f; };
		for (const x of vids) {
			const v = el("video"); v.controls = true; v.preload = "metadata"; v.setAttribute("playsinline", ""); v.src = url(x);
			v.onerror = () => v.replaceWith(el("div", "dq-meta", "This video could not load. It shows on the full queue page."));
			box.append(fig(v, x, "wide"));
		}
		for (const x of imgs) {
			const a = el("a"); a.href = url(x); a.target = "_blank"; a.rel = "noopener";
			const i = el("img"); i.src = url(x); i.alt = x.caption || "screenshot";
			i.onerror = () => a.replaceWith(el("div", "dq-meta", "This image could not load. It shows on the full queue page."));
			a.append(i); box.append(fig(a, x));
		}
		if (links.length) {
			const l = el("div", "dq-links"); l.append(el("span", "dq-meta", "LINKS"));
			for (const x of links) {
				if (!/^https?:\/\//i.test(x.url)) { l.append(el("span", "", x.caption ? `${x.caption}: ${x.url}` : x.url)); continue; }
				const a = el("a", "", x.caption || x.url); a.href = x.url; a.target = "_blank"; a.rel = "noopener noreferrer"; l.append(a);
			}
			box.append(l);
		}
		return box;
	}

	// A question's risk radar (src/core/items/risk.ts), as the full page draws it (app.js radarSvg, riskHtml): seven axes, one dot each, low ok, medium
	// warn, high danger, and no overall score. The server sends the axes with their level words. A tap on a dot, or the keyboard's focus, reads it into
	// the note under the radar; every line is also in the list under it, so nothing is only on hover.
	const SVG = "http://www.w3.org/2000/svg";
	const svg = (tag, attrs) => { const e = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, String(v)); return e; };
	// The radar from the server's geometry (src/risk/radar.ts), as the full page draws it (app.js radarSvg); a dot reads into the note.
	function radar(r, note) {
		const g = r.radar, byKey = Object.fromEntries(r.axes.map((x) => [x.key, x]));
		const s = svg("svg", { class: "dq-radar", viewBox: g.viewBox, role: "group", "aria-label": "Risk radar" });
		for (const p of g.rings) s.append(svg("polygon", { class: "ring", points: p }));
		for (const sp of g.spokes) {
			s.append(svg("line", { class: "axis", x1: g.center.x, y1: g.center.y, x2: sp.end.x, y2: sp.end.y }));
			const t = svg("text", { class: "rlbl", x: sp.label.x, y: sp.label.y, "text-anchor": sp.label.anchor });
			t.textContent = sp.label.text;
			s.append(t);
		}
		if (g.shape) s.append(svg("polygon", { class: "shape", points: g.shape }));
		const dots = [];
		for (const d of g.dots) {
			const x = byKey[d.key];
			if (!x) continue;
			const dot = svg("g", { class: `rdot lv-${x.level}`, tabindex: "0", role: "button", "aria-label": `${x.label}: ${x.level}, ${x.words}. ${x.why}` });
			dot.append(svg("circle", { class: "hit", cx: d.x, cy: d.y, r: 15 }), svg("circle", { class: "dotfill", cx: d.x, cy: d.y, r: 6.5 }));
			const read = () => { note.replaceChildren(el("b", "", `${x.label}: ${x.level}`), el("span", "", ` (${x.words}). ${x.why}`)); for (const o of dots) o.classList.toggle("on", o === dot); };
			dot.addEventListener("click", read); dot.addEventListener("focus", read);
			dot.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault?.(); read(); } });
			s.append(dot);
			dots.push(dot);
		}
		return s;
	}
	// The asker's recommendation beside the radar, as the full page shows it (app.js recommendationHtml).
	const REC_WORD = { approve: "Approve", reject: "Reject", modify: "Modify" };
	function recommendation(it) {
		const x = it.recommendation;
		if (!x?.action) return null;
		const box = el("div", `dq-rec rec-${x.action}`);
		box.append(el("div", "dq-meta", "RECOMMENDATION"), el("b", "", REC_WORD[x.action] || x.action));
		if (x.modify) box.append(el("div", "", `Change: ${x.modify}`));
		box.append(el("div", "dq-rec-why", x.why));
		return box;
	}
	function riskBlock(it) {
		const r = it.riskView;
		const rec = recommendation(it);
		if (!r?.axes?.length) return rec;
		const box = el("div", `dq-risk${r.flagged ? " flagged" : ""}`);
		box.append(el("div", "dq-meta", r.source === "command" ? "RISK FROM THE APPROVAL REQUEST" : "RISK, AS THE THREAD DECLARED IT"));
		if (rec) box.append(rec);
		const note = el("div", "dq-risk-note", "Tap a dot to read it.");
		note.setAttribute("aria-live", "polite");
		const list = el("details", "dq-risk-list");
		if (r.source === "command") list.setAttribute("open", "");
		const ul = el("ul");
		for (const x of r.axes) {
			const li = el("li", `lv-${x.level}`);
			li.append(el("b", "", x.label), el("span", "lvl", ` ${x.level} `), el("span", "", `(${x.words})`), el("span", "why", x.why));
			ul.append(li);
		}
		list.append(el("summary", "", "Risk by dimension"), ul);
		box.append(radar(r, note), note, list);
		return box;
	}
	// The options' tradeoff rows as the full page shows them (app.js tradeoffHtml): rows are options, columns the concerns (high = serves it best).
	const PIPS = { high: "●●●", medium: "●●○", low: "●○○" };
	function tradeoffTable(it) {
		const opts = it.options || [];
		const first = opts.find((o) => o.tradeoffs);
		if (!first) return null;
		const concerns = Object.keys(first.tradeoffs);
		const box = el("div", "dq-trade");
		box.append(el("div", "dq-meta", "TRADEOFFS · how well each option serves each concern"));
		const table = el("table"), head = el("tr"), body = el("tbody"), thead = el("thead");
		head.append(el("th", "", "Option"), ...concerns.map((c) => el("th", "", c)));
		thead.append(head);
		opts.forEach((o, k) => {
			const tr = el("tr", k === it.recommended ? "rec-row" : "");
			const th = inlineText(el("th"), o.label);
			if (k === it.recommended) th.append(el("span", "dq-tag", "Recommended"));
			tr.append(th, ...concerns.map((c) => { const lvl = o.tradeoffs?.[c] || ""; const td = el("td", `tv-${lvl}`); td.append(el("span", "pips", PIPS[lvl] || ""), el("span", "tw", ` ${lvl}`)); return td; }));
			body.append(tr);
		});
		table.append(thead, body);
		box.append(table);
		return box;
	}

	// Dismiss a mirrored card from these views only (Nathan, 2026-11-15 #68 / B2). Same auth path as an item dismiss; the thread request stays.
	// Do not set data-answered: that flag preserves answered cards across refresh; a dismissal must remove the node so Refresh keeps it gone.
	function mirrorDismiss(m, c, { row, tell, taps, lock, busy }) {
		const b = btn("Dismiss", "dq-sec", async () => {
			if (busy()) return;
			lock(true); tell("", "Sending…");
			try {
				const r = await post(`/api/cards/${encodeURIComponent(m.id)}/dismiss`, {});
				if (r.ok) {
					c.remove();
					remaining = Math.max(0, remaining - 1);
					count.textContent = remaining ? `${remaining} waiting` : DASH ? "clear" : "0 waiting";
					refresh();
					return;
				}
				tell("dq-bad", r.b.error || `HTTP ${r.status}`);
				if (r.status === 409) refresh();
			} catch (e) { tell("dq-bad", `Could not send: ${e?.message ?? e}`); }
			lock(false);
		});
		b.setAttribute("title", "Hide from these views; the thread request stays");
		taps.push(b);
		return b;
	}

	// A question card from another thread, answered in place, as a question is: its options are the choice list and its answer button, then a row with
	// Dismiss and the thread link. The answer button sends the choice and the card's fingerprint (`sig`) as this view saw it; the server re-reads the card in its thread and refuses one that
	// changed (409), and then the view reads the queue again so the live card replaces this one.
	function cardPanel(m, c) {
		const msg = el("div", "dq-msg");
		const row = el("div", "dq-actions");
		const tell = (cls, text) => { msg.className = `dq-msg ${cls}`.trim(); msg.textContent = text; };
		const own = threadLink(m);
		const taps = [];
		let sending = false;
		const lock = (on) => { sending = on; for (const b of taps) b.disabled = on; };
		const pick = picker(m.options, m.recommended, async (i, o) => {
				if (sending) return;
				lock(true); tell("", "Sending…");
				try {
					const r = await post(`/api/cards/${encodeURIComponent(m.id)}/answer`, { choice: i, sig: m.sig });
					if (r.ok) {
						c.dataset.answered = "1";
						pick.remove();
						row.replaceChildren(...(own ? [own] : []));
						tell("dq-ok", `Answered: ${r.b.choice || o.label}. It goes to its thread.`);
						remaining = Math.max(0, remaining - 1);
						count.textContent = remaining ? `${remaining} waiting` : DASH ? "clear" : "0 waiting";
						refresh();
						return;
					}
					tell("dq-bad", r.b.error || `HTTP ${r.status}`);
					if (r.status === 409) refresh();
				} catch (e) { tell("dq-bad", `Could not send: ${e?.message ?? e}`); }
				lock(false);
		}, tell);
		taps.push(...pick.taps);
		row.append(mirrorDismiss(m, c, { row, tell, taps, lock, busy: () => sending }));
		if (own) row.append(own);
		return [...pick.nodes, msg, row];
	}

	function card(it) {
		const c = el("div", "dq-card");
		c.append(el("div", `dq-kind ${it.kind}`, `${KIND[it.kind] || it.kind}${it.urgent === false && !it.secret && !it.cardRequest && !it.riskView?.flagged && !/^\s*(approval|secret)\s*$/i.test(it.tag || "") ? " · NOT URGENT" : ""}`));
		if (it.riskView?.flagged) c.append(el("div", "dq-risk-chip", it.riskView.chip));
		if (!it.mirrored) c.append(metaOf(it));
		c.append(el("div", "dq-title", it.title));
		if (it.context) c.append(context(it.context));
		if (!it.secret && it.details) c.append(technicalDetails(it.details));
		const risk = it.secret ? null : riskBlock(it);
		if (risk) c.append(risk);
		const ev = it.mirrored ? null : evidence(it);
		if (ev) c.append(ev);
		if (it.secret) {
			// The server says `ended` once no secret box waits in the thread (it timed out, or was cancelled or answered): never point at a box that is gone.
			if (it.secretRequest === "ended") c.append(el("div", "dq-msg dq-expired", "Request expired. Its secret box is closed: ask the thread to reopen it."));
			else c.append(el("div", "dq-ctx", "A secret is entered in its own thread, never here."));
			c.append(...panel(it, c, false));
			return c;
		}
		if (it.cardRequest) { c.append(el("div", "dq-ctx", "Act on the question card itself, in its thread. Dismiss stops tracking this item and does not answer the card.")); c.append(...panel(it, c, false)); return c; }
		const m = it.mirrored;
		if (m) {
			const where = el("div", "dq-meta", `${m.threadTitle} · ${m.server}`);
			c.insertBefore(where, c.children[1]);
			// An approval's command, exactly as T3 holds it: what is read is what would be approved.
			if (m.command) c.append(el("pre", "dq-cmd", m.command));
			// A question card is answered here, as the full page answers it (src/web/view-key.ts: a question card only, never an approval, goal, secret or link).
			if (m.type === "question" && m.answerable !== false && m.options?.length) { c.append(...cardPanel(m, c)); return c; }
			// Its options, as the full page lists them (read here, chosen in its thread); a card the page cannot answer says why instead.
			if (m.answerable === false) c.append(el("div", "dq-msg", m.why || "Answer it in its thread."));
			else if (m.options?.length) {
				const ol = el("ul", "dq-copts");
				m.options.forEach((o, k) => {
					const row = inlineText(el("li"), o.label);
					if (k === m.recommended) row.append(el("span", "", " (recommended)"));
					if (o.detail) row.append(inlineText(el("span"), `: ${o.detail}`));
					ol.append(row);
				});
				c.append(ol);
			}
			// The view key never answers an approval or a goal (they run or commit to something; anyone who reads the thread holds the key), a secret or a
			// link. Those are answered on the card itself, in its own thread, where T3 checks who you are: so their one link is that thread (in T3's phone
			// app it opens there in place). Never the queue page, which a phone's in-app browser opens without the page's cookie ("This page needs its link").
			// Every mirrored kind still gets Dismiss here (hides from these views only).
			const msg = el("div", "dq-msg");
			const row = el("div", "dq-actions");
			const tell = (cls, text) => { msg.className = `dq-msg ${cls}`.trim(); msg.textContent = text; };
			const taps = [];
			let sending = false;
			const lock = (on) => { sending = on; for (const b of taps) b.disabled = on; };
			const t = threadLink(m, "dq-pill rec");
			const verb = m.type === "question" ? "Answer it" : m.type === "approval" || m.type === "goal" ? "Approve or decline it" : "Act on it";
			tell("", t ? `${verb} on its card, in its thread: open the thread and it is there.` : `${verb} on its card, in “${m.threadTitle}” on ${m.server} in T3.`);
			row.append(mirrorDismiss(m, c, { row, tell, taps, lock, busy: () => sending }));
			if (t) { t.textContent = "Open the thread to answer"; row.append(t); }
			c.append(msg, row);
			return c;
		}
		// The ruling the question proposes rides in the save offer under the options (rulingOffer), as the full page shows it beside the answer.
		c.append(...panel(it, c, true));
		return c;
	}
	// One card per snoozed question: when it returns, and the one-press actions its kind supports. Bring back now puts it on the waiting list at once; Dismiss
	// closes it for every kind, including a secret and a card pointer (Nathan, 2026-11-15 #68): those also get Bring back now and the thread link, as Waiting's
	// panel gives them Snooze, Dismiss and the thread link. Both are the view key's own writes (src/web/view-key.ts). The server decides; on success the view reads the queue again.
	// A card is made once per item and kept (snoozedCards), so a redraw never drops a press in flight: its lock lives with the card.
	function snoozedCard(it) {
		const c = el("div", "dq-card");
		const title = el("div", "dq-title", it.title);
		const meta = el("div", "dq-meta");
		const msg = el("div", "dq-msg");
		const row = el("div", "dq-actions");
		const taps = [];
		let sending = false;
		const lock = (on) => { sending = on; for (const b of taps) b.disabled = on; };
		async function act(action, said) {
			if (sending) return;
			lock(true); msg.className = "dq-msg"; msg.textContent = "Sending…";
			try {
				const r = await postItem(it.id, action, {});
				// The Decisions view re-reads the queue in place; the plain view reloads its list, so the question moves back to waiting there too.
				if (r.ok) { msg.className = "dq-msg dq-ok"; msg.textContent = said; if (DASH) refresh(); else load(); return; }
				msg.className = "dq-msg dq-bad"; msg.textContent = r.b.error || `HTTP ${r.status}`;
			} catch (e) { msg.className = "dq-msg dq-bad"; msg.textContent = `Could not send: ${e?.message ?? e}`; }
			lock(false);
		}
		taps.push(btn("Bring back now", "dq-sec rec", () => act("unsnooze", "Back on the waiting list.")));
		taps.push(btn("Dismiss", "dq-sec", () => act("dismiss", "Dismissed. It is off the queue and nothing was answered.")));
		const own = threadLink(it);
		row.append(...taps, ...(own ? [own] : []));
		c.append(el("div", `dq-kind ${it.kind}`, KIND[it.kind] || it.kind), title, meta);
		if (it.context) c.append(context(it.context));
		if (!it.secret && it.details) c.append(technicalDetails(it.details));
		c.append(msg, row);
		return { node: c, update: (x) => { title.textContent = x.title; meta.textContent = `${x.thread} · returns ${returnsAt(x.snooze.until)}`; } };
	}
	if (DASH) { dash(); return; }
	reload.addEventListener("click", load);
	load();

	function dash() {
		head.firstChild.textContent = "Decisions ";
		const health = el("details", "dq-health");
		wrap.insertBefore(health, list);
		const tabs = el("div", "dq-tabs");
		// Snoozed sits right after Waiting, with a count as Waiting has, so what is put off is one tap from what is waiting.
		// Reviews of merged work sit beside Ideas: nobody waits on either, so neither is counted in Waiting.
		const names = ["Waiting", "Snoozed", "Ideas", "Reviews", "Rulings", "Recent"];
		const queueTabs = new Set(["Waiting", "Snoozed", "Ideas", "Reviews"]);
		let tab = "Waiting";
		const btns = names.map((n) => {
			const b = el("button", "dq-tab", n); b.type = "button";
			if (queueTabs.has(n)) b.append(el("span", "dq-tab-n", "…"));
			b.addEventListener("click", () => { tab = n; paint(); show(); }); tabs.append(b); return b;
		});
		const tabCount = (n, v) => { const b = btns[names.indexOf(n)]; b.querySelector(".dq-tab-n").textContent = String(v); b.setAttribute("aria-label", `${n}, ${v}`); };
		wrap.insertBefore(tabs, list);
		const panes = Object.fromEntries(names.map((n) => [n, el("div")]));
		for (const n of queueTabs) panes[n].style.cssText = "display:flex;flex-direction:column;gap:12px";
		list.replaceChildren(...names.map((n) => panes[n]));
		const paint = () => { btns.forEach((b, i) => b.classList.toggle("on", names[i] === tab)); for (const n of names) panes[n].style.display = n === tab ? "" : "none"; };
		// One line per machine the queue can't reach (a sleeping laptop), so "clear" never claims more than it can see.
		const away = el("div", "dq-msg dq-away");
		panes.Waiting.append(away);
		const cards = new Map(); // item ID -> its card; kept while he is choosing, so a refresh never resets his pick
		let lastHealth, lastHealthLimits, lastOverhead;
		let focused = false;
		const bad = (pane, e) => pane.replaceChildren(el("div", "dq-msg dq-bad", `Could not reach the queue: ${e?.message ?? e}`));
		const snoozedCards = new Map(); // item ID -> its card
		function paintSnoozed(rows) {
			tabCount("Snoozed", rows.length);
			const soonest = [...rows].sort((a, b) => String(a.snooze.until).localeCompare(String(b.snooze.until)));
			const ids = new Set(soonest.map((i) => i.id));
			for (const id of [...snoozedCards.keys()]) if (!ids.has(id)) snoozedCards.delete(id);
			const nodes = soonest.map((it) => {
				let k = snoozedCards.get(it.id);
				if (!k) { k = snoozedCard(it); snoozedCards.set(it.id, k); }
				k.update(it);
				return k.node;
			});
			panes.Snoozed.replaceChildren(...(nodes.length ? nodes : [el("div", "dq-empty", "Nothing snoozed.")]));
		}
		const paneOf = (it) => panes[it.kind === "idea" ? "Ideas" : it.kind === "review" ? "Reviews" : "Waiting"];
		// Each pane's item cards in the order the server ranked them (a flagged one first in its kind), however many were added, redrawn or flagged since the
		// last read. Only the item cards move: a card answered here, the unreachable-machines line and the empty note keep their places, and nothing is
		// touched when the order already holds.
		function inServerOrder(items) {
			for (const pane of [panes.Waiting, panes.Ideas, panes.Reviews]) {
				const want = items.filter((it) => paneOf(it) === pane).map((it) => cards.get(it.id)).filter((n) => n?.parentNode === pane);
				const set = new Set(want);
				let k = 0;
				const next = [...pane.children].map((n) => (set.has(n) ? want[k++] : n));
				// Move only the cards out of place, one at a time: the rest, and a field being typed in, are never taken out of the page.
				next.forEach((n, i) => { if (pane.children[i] !== n) pane.insertBefore(n, pane.children[i] || null); });
			}
		}
		function paintActive(items, snoozed) {
			const ids = new Set(items.map((i) => i.id));
			const put = new Set(snoozed.map((i) => i.id));
			// Keep local confirmations and in-flight picks. Replace a snoozed confirmation when its card returns.
			for (const [id, c] of cards) if (!ids.has(id) && (!c.dataset.answered || (c.dataset.answered === "snoozed" && !put.has(id)))) { c.remove(); cards.delete(id); }
			for (const it of items) {
				const old = cards.get(it.id);
				const back = old?.dataset.answered === "snoozed";
				// A question card is redrawn only when its declaration was replaced (asked again by its id); a mirrored one when its card changed.
				const sig = it.mirrored ? it.mirrored.sig : JSON.stringify([it.riskView, it.recommendation]);
				if (old && !back && (old.dataset.answered || old.dataset.sig === sig)) continue;
				// A card with a press in flight is left as it is: a redraw would unlock it and lose the reply. The next read redraws it.
				if (old && !back && old.keep?.busy()) continue;
				const c = card(it);
				c.dataset.sig = sig;
				// A card redrawn for a revised declaration keeps what he was typing and the option he had picked.
				if (old && !back && old.keep && c.keep) c.keep.apply(old.keep.read());
				cards.set(it.id, c);
				// Where it already stands it is swapped in place, so the cards around it are not moved (a field being typed in keeps its focus).
				if (old && (back || it.mirrored || old.parentNode === paneOf(it))) old.replaceWith(c);
				else {
					old?.remove();
					paneOf(it).append(c);
				}
			}
			inServerOrder(items);
			for (const [n, message] of [["Waiting", "Nothing waiting. The queue is clear."], ["Ideas", "No ideas waiting."], ["Reviews", "No reviews open."]]) {
				panes[n].querySelector(".dq-empty")?.remove();
				if (!panes[n].querySelector(".dq-card")) panes[n].append(el("div", "dq-empty", message));
			}
		}
		async function waiting() {
			try {
				const q = await (await authFetch(`${BASE}/api/queue`, { cache: "no-store" })).json();
				testMode(q);
				const h = q.health;
				lastHealth = h; lastHealthLimits = q.healthLimits; lastOverhead = q.overhead;
				paintHealth(health, h, q.healthLimits, q.overhead);
				const hm = (t) => { const d = new Date(t); return isNaN(d) ? "a while" : d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); };
				const gone = q.unreachable || [];
				away.style.display = gone.length ? "" : "none";
				away.replaceChildren(...gone.map((u) => el("div", "", `${u.server[0].toUpperCase()}${u.server.slice(1)} not reachable since ${hm(u.since)} (asleep?). What waits there may be missing or out of date; it shows when ${u.server} wakes.`)));
				const items = [...(q.items || []), ...(q.cards || []).map(fromCard)];
				const ideas = q.ideas || [];
				const reviews = q.reviews || [];
				const later = q.snoozed || [];
				remaining = items.length;
count.textContent = items.length ? `${items.length} waiting` : "clear";
				tabCount("Waiting", items.length);
				tabCount("Ideas", ideas.length);
				tabCount("Reviews", reviews.length);
				paintActive([...items, ...ideas, ...reviews], later);
				paintSnoozed(later);
				if (ITEM && !focused && cards.has(ITEM)) {
					focused = true;
					cards.get(ITEM).classList.add("dq-focus");
					if (ideas.some((it) => it.id === ITEM)) { tab = "Ideas"; paint(); }
					else if (reviews.some((it) => it.id === ITEM)) { tab = "Reviews"; paint(); }
				}
			} catch (e) {
				paintHealth(health, lastHealth ? { ...lastHealth, unknown: [...(lastHealth.unknown || []), "Queue refresh unavailable"] } : null, lastHealthLimits, lastOverhead);
				count.textContent = "?"; if (!cards.size) bad(panes.Waiting, e);
			}
		}
		// Confirming puts a ruling in force, which the view key may never do (src/web/view-key.ts), so the button opens that ruling on the full page. This is
		// the ONE link here that needs a browser signed in to the page (Nathan, 2026-12-22); the pane says so, and it carries no key.
		function confirmLink(id) {
			const row = el("div", "dq-actions"), a = el("a", "dq-pill rec", "Review and confirm");
			a.href = `${BASE}/rulings#${encodeURIComponent(id)}`; a.target = "_blank"; a.rel = "noopener"; a.setAttribute("aria-label", `Review and confirm ${id} on the full page`);
			row.append(a); return row;
		}
		async function rulings() {
			try {
				const r = (await (await authFetch(`${BASE}/api/rulings`, { cache: "no-store" })).json()).rulings || [];
				const live = r.filter((x) => x.status !== "retired");
				// The ones waiting for the principal come first, under their own heading: a proposal binds no one until it is confirmed.
				const waits = live.filter((x) => x.status === "proposed"), rest = live.filter((x) => x.status !== "proposed");
				if (!live.length) { panes.Rulings.replaceChildren(el("div", "dq-empty", "No rulings in force.")); return; }
				const ruling = (x) => {
					const row = el("div", "dq-row");
					const meta = `${x.id} · ${x.expired ? `expired ${x.expires}` : x.status === "in-force" ? (x.confirmed ? "in force" : "in force, unconfirmed") : x.pendingFeedback ? "rewording requested" : "proposed"}${x.cited ? ` · cited ${x.cited}×` : ""}${x.scope && x.scope !== "steward" ? ` · applies to ${x.scope === "everywhere" ? "every agent" : x.scope.replace(/^repo:/, "")}` : ""}${x.untilClosed ? ` · until ${x.untilClosed} closes` : ""}`;
					row.append(el("div", "dq-meta", meta), el("div", "dq-ctx", x.decides));
					if (x.status === "proposed") { if (x.words) row.append(el("div", "dq-meta", `Your words: “${x.words}”`)); row.append(confirmLink(x.id)); }
					return row;
				};
				panes.Rulings.replaceChildren(
					...(waits.length ? [el("div", "dq-l", `Waiting for you (${waits.length})`), el("div", "dq-meta", "Not in force until you confirm. The button opens the full page, in a browser signed in to the queue."), ...waits.map(ruling), el("div", "dq-l", rest.some((x) => x.expired) ? "In force or expired" : `In force (${rest.length})`)] : []),
					...rest.map(ruling), el("div", "dq-meta", "Change a ruling on the queue page."));
			} catch (e) { bad(panes.Rulings, e); }
		}
		const whenOf = (t) => (t ? new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "");
		// A ruling that retired by itself when its issue or PR closed (#178) shows in Recent with a link to that issue or PR.
		function closedRow(x) {
			const row = el("div", "dq-row");
			const m = /^([^/#\s]+)\/([^/#\s]+)#(\d+)$/.exec(x.untilClosed || "");
			const link = el("a", "dq-link", x.untilClosed || "its task");
			if (m) { link.href = `https://github.com/${m[1]}/${m[2]}/issues/${m[3]}`; link.target = "_blank"; link.rel = "noopener"; }
			const how = el("div", "dq-ctx");
			how.append(el("span", "", "Retired by itself when "), link, el("span", "", " closed"));
			row.append(el("div", "dq-meta", `${x.id} · ${whenOf(x.retiredAt)}`), el("div", "dq-l", x.decides), how);
			return row;
		}
		async function recent() {
			try {
				const items = (await (await authFetch(`${BASE}/api/recent`, { cache: "no-store" })).json()).items || [];
				let closed = [];
				try {
					const rs = (await (await authFetch(`${BASE}/api/rulings`, { cache: "no-store" })).json()).rulings || [];
					closed = rs.filter((x) => x.status === "retired" && x.retiredHow === "until-closed");
				} catch { closed = []; }
				if (!items.length && !closed.length) { panes.Recent.replaceChildren(el("div", "dq-empty", "Nothing answered yet.")); return; }
				const rows = items.map((it) => {
					const row = el("div", "dq-row");
					const how = it.status === "answered-on-card" ? "answered on its question card" : it.status === "dismissed" ? `dismissed${it.dismissal?.note ? ` · ${it.dismissal.note}` : ""}` : `${it.answer?.label ?? ""}${it.answer?.note ? ` · ${it.answer.note}` : ""}`;
					row.append(el("div", "dq-meta", `${it.id} · ${whenOf(it.at)}`), el("div", "dq-l", it.title), el("div", "dq-ctx", how));
					return { at: Date.parse(it.at) || 0, row };
				});
				for (const x of closed) rows.push({ at: Date.parse(x.retiredAt) || 0, row: closedRow(x) });
				panes.Recent.replaceChildren(...rows.sort((a, b) => b.at - a.at).map((r) => r.row));
			} catch (e) { bad(panes.Recent, e); }
		}
		const show = () => (queueTabs.has(tab) ? waiting() : tab === "Rulings" ? rulings() : recent());
// A tap that settled a card re-reads the queue, so the Snoozed tab and the counts follow at once.
refresh = waiting;
		reload.addEventListener("click", show);
		paint();
		waiting();
		// Keep the count and the open tab current while he is looking; a hidden frame does no work.
		setInterval(() => { if (document.visibilityState !== "hidden") { waiting(); if (!queueTabs.has(tab)) show(); } }, 20000);
	}
})();
