/** The events of the rulings passes (#178, src/core/engine/engine-rulings.ts), kept beside the main registry so it stays under its size cap. */
import { T } from "./fields.ts";
import { type EventSpec, e, f, failure, int } from "./registry-spec.ts";

export const RULINGS_EVENTS = {
	/** A pass over rulings that last until an issue or PR closes: how many retired, stayed live, or could not be read (each of those is an alarm too). */
	"rulings-until-closed": e("info", { retired: int(), live: int(), failed: int() }),
	"rulings-until-closed-error": failure(),
	/** The ruling auto-offer's verdict on the principal's words: never the words, only where they came from and what was done. */
	"ruling-offer": e("info", {
		mode: f(T.enm("shadow", "live")),
		outcome: f(T.enm("recorded", "filed", "skipped", "one-off")),
		from: f(T.enm("answer-note", "direction", "relayed")),
		pct: int(),
	}),
	"ruling-offer-error": failure(),
} satisfies Record<string, EventSpec>;
