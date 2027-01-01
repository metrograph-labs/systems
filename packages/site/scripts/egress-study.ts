// The cells of the egress queue as a study with terms, for its exporter and for the test of its copy. The caller loads the
// catalog, as for the study of the memory, and this file imports only its types.

import type { EgressSpec } from "../../cells/src/egress.ts";
import type { Cell } from "../../harness/src/index.ts";
import { egressTermsOf } from "./egress-terms.ts";
import type { LimitCell } from "./limit-copy.ts";

/** This function gives the study of the egress queue from its catalog: one spec for each cell, in one sequence. */
export const egressStudy = (catalog: { readonly EGRESS_CELLS: readonly Cell[]; readonly EGRESS_SPECS: readonly EgressSpec[] }): LimitCell[] =>
  catalog.EGRESS_CELLS.map((cell, index) => {
    const spec = catalog.EGRESS_SPECS[index]!;
    const { prediction } = cell;
    const law = prediction.detects === null ? prediction.egress : undefined;
    if (law === undefined) throw new Error(`${cell.name} has no law of the qdisc`);
    return {
      cell,
      id: spec.plan,
      name: spec.name,
      why: spec.why,
      terms: (counted) =>
        egressTermsOf(
          spec,
          law,
          counted.map((run) => {
            if (run.egress === undefined) throw new Error(`${cell.name}: env ${run.environment} run ${run.index} has no reading of the qdisc`);
            return run.egress;
          }),
        ),
      follows: (count) => `Each datagram of the ${count} counted runs has the outcome of the law, and each departure is inside its band.`,
    };
  });
