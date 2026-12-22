import { LADDER_FORMAT, type Ladder } from "@mark1russell7/rigor-bench";
import { type Rung, RUNGS, activeOf, TENANT_RATE } from "./ladder.ts";
import { RECOVERY_LADDER } from "./recovery.ts";

/**
 * The scale ladder of the reference service as one document: each count of tenants, with the
 * budgets that a scheduled gate holds. The nightly cells `LADDER` hold the share of failed
 * requests. The weekly drills `RD` hold the recovery, for each rung that has drills.
 *
 * The document is the file `ladders/tenants.json` at the root of the repository, thus a reader
 * outside of this repository needs no code. A test holds the file equal to this value.
 */

/** This name is the measure of the availability: the share of the requests with no good reply in time. */
export const FAILED_REQUESTS = "failed requests";

/** This function gives the share of failed requests that a rung permits, with no noise of the floating-point difference. */
const limitOf = (rung: Rung): number => Math.round((1 - rung.availability) * 1e6) / 1e6;

/** This ladder is the ladder of the reference service. Its rungs are those of the load. */
export const TENANT_LADDER: Ladder = {
  format: LADDER_FORMAT,
  subject: "the reference service for tenants",
  dimensions: [{ name: "tenants", describe: `one tenant: ten percent of them are active, and each active tenant sends ${TENANT_RATE} requests each second` }],
  rungs: RUNGS.map((rung) => {
    const recovery = RECOVERY_LADDER.rungs.find((one) => one.at["tenants"] === rung.tenants);
    const load = `cells LADDER.${rung.tenants} (${activeOf(rung)} active)`;
    return {
      name: String(rung.tenants),
      at: { tenants: rung.tenants },
      budgets: [{ kind: "rate", measure: FAILED_REQUESTS, limit: limitOf(rung) }, ...(recovery?.budgets ?? [])],
      test: recovery === undefined ? load : `${load}, ${recovery.test}`,
      locked: recovery?.locked ?? true,
    };
  }),
};
