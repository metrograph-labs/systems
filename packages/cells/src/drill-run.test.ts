import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/**
 * These tests start the runner of the cells as the workflow Cells starts it, in its own process. Only
 * `runCell` is a replacement (`drill-run.setup.ts`). The exit code of the runner is the result of the
 * workflow step, thus these tests hold the rule that a drill that does not hold fails its run.
 */
const out = mkdtempSync(join(tmpdir(), "drill-run-"));
afterAll(() => rmSync(out, { recursive: true, force: true }));

/** This environment has no variable of the outer test run, and no selection of the outer run. */
const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(VITEST|CELLS|NODE_V8_COVERAGE|TEST$)/.test(name)));

/** This function starts the runner on a selection, and it gives the exit code, the output and the decisions of the summary. */
const start = (name: string, only: string, decision: string, shard = "0/1") => {
  const folder = join(out, name);
  const env = { ...clean, CELLS: "1", CELLS_DEBUG: "1", CELLS_ONLY: only, CELLS_SHARD: shard, CELLS_OUT: folder, DRILL_DECISION: decision };
  const args = [fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url)), "run", "--config", "src/drill-run.config.ts", "--root", "."];
  const { status, stdout, stderr } = spawnSync(process.execPath, args, { cwd: fileURLToPath(new URL("..", import.meta.url)), env, encoding: "utf8" });
  const summary = readFileSync(join(folder, "summary.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { name: string; decision: string });
  return { status, text: `${stdout}${stderr}`, decisions: summary.map((line) => `${line.name.split(" ")[0]} ${line.decision}`) };
};

const DRILLS = "^RD[.]100[.]";
const MIXED = "^(RD[.]100[.]|LADDER[.])";

describe("the exit code of a run of the cells", () => {
  it("is 1 when only the drills are selected and one fails, and each drill has its record", () => {
    const run = start("fails", DRILLS, "fails");
    expect(run.text).toContain("a recovery drill did not hold");
    expect(run.status).toBe(1);
    expect(run.decisions).toEqual(["RD.100.failover fails", "RD.100.restore fails"]);
  });

  it("is 0 when only the drills are selected and each holds", () => {
    const run = start("holds", DRILLS, "holds");
    expect(run.status, run.text).toBe(0);
    expect(run.decisions).toEqual(["RD.100.failover holds", "RD.100.restore holds"]);
  });

  it("is 0 when a failing drill operates with other cells: it is a finding", () => {
    const run = start("mixed", MIXED, "fails");
    expect(run.status, run.text).toBe(0);
    expect(run.decisions.length).toBeGreaterThan(2);
  });

  it("is 0 when a shard has one failing drill and a different shard has the other cells", () => {
    const run = start("shard", MIXED, "fails", "0/1000");
    expect(run.status, run.text).toBe(0);
    expect(run.decisions).toEqual(["RD.100.failover fails"]);
  });
});
