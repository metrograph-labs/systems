// The cells of the memory as a study with terms, for its exporter and for the test of its copy. The catalog reads the HZ
// of the kernel when it loads, thus the caller loads it, and this file imports only its types.

import type { MemorySpec } from "../../cells/src/memory.ts";
import type { Cell } from "../../harness/src/index.ts";
import type { LimitCell } from "./limit-copy.ts";
import { memoryTermsOf } from "./memory-terms.ts";

/** This function gives the study of the memory from its catalog: one spec for each cell, in one sequence. */
export const memoryStudy = (catalog: { readonly MEMORY_CELLS: readonly Cell[]; readonly MEMORY_SPECS: readonly MemorySpec[] }): LimitCell[] =>
  catalog.MEMORY_CELLS.map((cell, index) => {
    const spec = catalog.MEMORY_SPECS[index]!;
    return {
      cell,
      id: spec.plan,
      name: spec.name,
      why: spec.why,
      terms: (counted) =>
        memoryTermsOf(
          spec.law,
          counted.map((run) => {
            if (run.memory === undefined) throw new Error(`${cell.name}: env ${run.environment} run ${run.index} has no reading of the memory`);
            return run.memory;
          }),
        ),
      follows: (count) => `Each of the ${count} counted runs follows the law of the memory limit.`,
    };
  });
