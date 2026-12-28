// The page's theme, applied before the first paint: loaded in <head> without defer, so the saved choice is on <html> before the stylesheet
// draws anything. Deepfield unless this device saved Tokyo Night with the header's switch (app.js toggleTheme). Keep THEMES in step with app.js.
"use strict";
(() => {
	const THEMES = { deepfield: "#020509", tokyo: "#16161e" };
	let t = "deepfield";
	try { const saved = localStorage.getItem("decisions-theme"); if (saved && Object.hasOwn(THEMES, saved)) t = saved; } catch { /* storage blocked: the default */ }
	document.documentElement.dataset.theme = t;
	document.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEMES[t]);
})();
