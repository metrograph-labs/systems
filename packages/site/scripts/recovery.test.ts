import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("./recovery.ts", import.meta.url));

/** A round starts each exporter with folders only (copies.ts), and the Sunday run of the workflow Cells gives the run and the commit. */
describe("the export of the recovery drills", () => {
  let folder = "";
  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), "recovery-"));
    // the folder of a shard with no record: the read of the drills stops the script, after the read of its arguments
    writeFileSync(join(folder, "summary.ndjson"), "");
    writeFileSync(join(folder, "runner.txt"), "kernel: 7.0.0\n");
  });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  const start = (args: readonly string[], env: Readonly<Record<string, string>>) => {
    const { GITHUB_RUN_ID: _run, WORKFLOW_RUNS: _runs, ...rest } = process.env;
    return spawnSync(process.execPath, ["--import", "tsx", SCRIPT, ...args], { env: { ...rest, ...env }, encoding: "utf8" });
  };

  it("takes the folders only, as each exporter of a round, with the run from the environment", () => {
    const done = start([folder], { GITHUB_RUN_ID: "52134077816" });
    expect(done.status).toBe(1);
    expect(done.stderr).toContain("the folders have no record of RD.");
  }, 30_000);

  it("takes the run and the commit of the Sunday run", () => {
    expect(start(["--check", "--run", "1", "--commit", "abc", folder], {}).stderr).toContain("the folders have no record of RD.");
  }, 30_000);

  it("stops when no run made the records", () => {
    expect(start([folder], {}).stderr).toContain("the page links the runs of its records");
  }, 30_000);
});
