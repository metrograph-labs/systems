/**
 * The study that the page of the timers shows. The copy of the network failures has the firings of its timers from its
 * first refresh with the field `timers` (`scripts/timing.ts`). Until then, the page shows the runs of the lab machine.
 */
import faults from "../data/faults-2026-12-10.json";
import harness from "../data/harness-2026-10-13.json";
import { timersFrom } from "./timing.ts";

export const TIMERS = timersFrom(faults, harness);
