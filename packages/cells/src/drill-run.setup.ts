import type { Cell, CellResult, Decision, Verdict } from "@mark1russell7/harness";
import { vi } from "vitest";

/**
 * This file is the setup of the runner in `drill-run.test.ts`. It replaces `runCell`, thus the runner
 * needs no Docker. Each cell gets one empty run, and the decision that DRILL_DECISION names.
 */
vi.mock("@mark1russell7/harness", async (load) => ({
  ...(await load<typeof import("@mark1russell7/harness")>()),
  runCell: async (cell: Cell): Promise<CellResult> => {
    const verdict: Verdict = { decision: process.env["DRILL_DECISION"] as Decision, counted: 1, voided: 0, band: null, outside: [], median: null, medianInterval: null, why: "the decision of the test" };
    const at = { started: "2026-01-01T00:00:00.000Z", ended: "2026-01-01T00:00:01.000Z" };
    return { cell, manifests: [], runs: [{}], warmups: [], measured: [], verdict, at } as unknown as CellResult;
  },
}));
