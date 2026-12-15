/** The events kept in files of their own beside the main registry (src/core/obs/registry-events.ts), so it stays under its size cap. */
import { AUTH_EVENTS } from "./registry-events-auth.ts";
import { FRESH_EVENTS } from "./registry-events-fresh.ts";
import { RULINGS_EVENTS } from "./registry-events-rulings.ts";

export const SPLIT_EVENTS = { ...FRESH_EVENTS, ...RULINGS_EVENTS, ...AUTH_EVENTS };
