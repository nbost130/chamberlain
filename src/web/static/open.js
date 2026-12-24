// The `/open` page a desktop browser gets for a link another app opened (../thread-links.ts openPage): the page's own meta refresh hands the
// thread to the app, then this closes the tab, which has nothing left to show. A browser lets a page close its own tab only while that tab has no
// history, which is also the only tab this may close: one the link opened, never one the person was already using.
(() => {
	if (history.length > 1) return;
	const CLOSE_MS = 3000; // long enough for a busy machine to start the app: a tab closed before that can take the launch with it
	const PROMPT_BLUR_MS = 500; // the browser's own "Open T3 Code?" question takes the focus this soon; the app, a new process, takes longer
	const PROMPT_MAX_MS = 30000; // how long that question may wait for its answer
	const close = (ms) => setTimeout(() => window.close(), ms);
	const started = performance.now();
	let timer = close(CLOSE_MS);
	window.addEventListener("blur", () => {
		if (performance.now() - started > PROMPT_BLUR_MS) return;
		clearTimeout(timer);
		timer = close(PROMPT_MAX_MS);
		// Answered: the focus is back on the page.
		window.addEventListener("focus", () => { clearTimeout(timer); timer = close(CLOSE_MS); }, { once: true });
	}, { once: true });
})();
