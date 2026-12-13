/**
 * `rulings` in config.json. Today one key: `autoOffer`, the ruling auto-offer (src/core/ops/ruling-offer.ts).
 *
 *   "rulings": { "autoOffer": { "mode": "off" | "shadow" | "live" } }
 *
 * Off by default, and off it hears nothing and makes no model call. It has no provider of its own: it asks the idle-thread classifier's
 * provider (`sweep.idleParents.classifier`), under that section's consent switch, redaction and daily budget, so with that provider
 * `"none"` it is off whatever this says. `shadow` records each verdict and files nothing; `live` files a `ruling` question for each yes.
 * Unknown keys throw, as elsewhere.
 */
import { type Obj, object } from "./config-fields.ts";

export type AutoOfferMode = "off" | "shadow" | "live";
export type RulingsConfig = { autoOffer: { mode: AutoOfferMode } };
export const RULINGS_DEFAULTS: RulingsConfig = { autoOffer: { mode: "off" } };

const W = "rulings";

/** The `rulings` section, checked; the defaults when it is absent or null. */
export function parseRulingsConfig(raw: unknown): RulingsConfig {
	if (raw === undefined || raw === null) return RULINGS_DEFAULTS;
	const o = object(raw, W, ["autoOffer"]);
	if (o.autoOffer === undefined) return RULINGS_DEFAULTS;
	const a: Obj = object(o.autoOffer, `${W}.autoOffer`, ["mode"]);
	const mode = a.mode ?? "off";
	if (mode !== "off" && mode !== "shadow" && mode !== "live")
		throw Error(`${W}.autoOffer: mode must be off, shadow or live`);
	return { autoOffer: { mode } };
}
