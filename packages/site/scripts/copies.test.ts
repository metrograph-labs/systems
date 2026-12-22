import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exportCopies, withRuns, workflowRunsOf } from "./copies.ts";

describe("the exporters of a copy", () => {
  const out = mkdtempSync(join(tmpdir(), "copies-"));
  afterEach(() => rmSync(out, { recursive: true, force: true }));

  it("takes only the name of a script of this folder", () => {
    for (const name of ["../../cells/src/all", "port-range.ts", "Port", ""])
      expect(() => exportCopies([name], out, [], ["1"])).toThrow("is not the name of an exporter");
  });
});

describe("the runs of CI of a copy", () => {
  it("are the run of the job, or the runs that a person names", () => {
    expect(workflowRunsOf({ GITHUB_RUN_ID: "7" })).toEqual(["7"]);
    expect(workflowRunsOf({ GITHUB_RUN_ID: "7", WORKFLOW_RUNS: "5 6" })).toEqual(["5", "6"]);
    expect(() => workflowRunsOf({})).toThrow("set WORKFLOW_RUNS");
    expect(() => workflowRunsOf({ WORKFLOW_RUNS: "5,6" })).toThrow("a run ID is a number");
  });

  it("go after the commit of the copy, and replace the runs that it had", () => {
    const once = withRuns('{"ranAt":"2026-12-18","commit":"c","workflowRuns":["1"],"cells":[]}', ["5", "6"]);
    expect(Object.entries(JSON.parse(once) as object)).toEqual([["ranAt", "2026-12-18"], ["commit", "c"], ["workflowRuns", ["5", "6"]], ["cells", []]]);
    expect(withRuns(once, ["5", "6"])).toBe(once);
  });

  it("go to the end of a copy with no commit", () => {
    expect(Object.keys(JSON.parse(withRuns('{"ranAt":"2026-10-17","cells":[]}', ["5"])) as object)).toEqual(["ranAt", "cells", "workflowRuns"]);
  });
});
