import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Distribution, Judged, KindCell, KindCellRecord, KindCellRecordV1, KindCellResult } from "@mark1russell7/kind";
import { DISTRIBUTIONS, FORMAT, FORMAT_V1, calibrationOf, cellsTable, distributionPairs, distributionTable, judgeKind, kindRecordProblems, runKindCells, shardOf, upgrade } from "@mark1russell7/kind";
import { describe, expect, it } from "vitest";
import { invokePath, outputValue } from "@procedures/client";
import { codeHere } from "./commit.ts";
import { DISTRIBUTIONS_NAME, K3S_GATE_CELL, K3S_GATE_SHARD, distributionCells, distributionResult } from "./kind-distributions.ts";
import { KIND_GATE_NAME, gateDecision, kindGateCells, networkShard, tierShard } from "./kind-gate.ts";
import { networkRegistry } from "./kind-network.ts";
import { KIND_CATALOG } from "./kinds.ts";
import { kindPhases } from "./kind-runs.ts";
import { TIER_CELLS, tierRegistry } from "./kind-tiers.ts";
import { KIND_SELECTIONS } from "./own-refresh.ts";

/**
 * The runner of the kind catalogs, T07, T15 and T18. It starts only with KIND_LAB=1, because it makes
 * kind clusters in Docker. CI starts it on GitHub's runners (.github/workflows/kind.yml).
 * - KIND_ONLY selects the cells whose names match a regular expression. The name `gate` selects the gate
 *   of a pull request (`kind-gate.ts`), each cell with its runs of the gate. Then each cell of a fault must
 *   hold, each calibration must count a run, and no cell waits. The name of a study with a schedule of its own
 *   selects the cells of that study (`KIND_SELECTIONS`), for example `refresh-mesh`. A page shows the records of
 *   that run, thus each record must pin its programs. The name `distributions` does each of its cells on kind and on k3s
 *   (`kind-distributions.ts`), and it writes the comparison to `distributions.json`.
 * - KIND_SHARD=i/n takes the i-th of n equal shares of the estimated time, the cells of one mode together.
 * - KIND_OUT is the folder of the raw records and of summary.ndjson (the default is out/kind/).
 * - KIND_WORK is the folder of the run folder of each cluster, outside the output: a kubeconfig holds credentials.
 * - KIND_ENVIRONMENTS is the number of new clusters for each group of cells (the default is 2).
 * - KIND_RUNS replaces the run count of each cell, for a smoke run.
 * - KIND_MODES names the dataplanes that the runner can do: the kube-proxy modes and `cilium`. Each cell of another mode waits,
 *   with the reason in KIND_WAITING, as a line of summary.ndjson.
 * - KIND_AMBIENT_WAITING, when it is not empty, is why the runner cannot do the ambient flavor of
 *   Istio: a module of istio-cni that does not load. Each ambient cell then waits with that reason.
 * - KIND_IDLE is the idle share of the CPUs that a run waits for (the default is 0.6).
 * - KIND_BOUND is the bound of each cell in each environment, as a factor of its estimate (the default is
 *   `BOUND_FACTOR`, 3). A cell at its bound stops, and `phase.ndjson` tells the phase of the stop.
 *
 * KIND_JUDGE=<folder> judges the raw records under a folder again with the cells of today,
 * by name, and prints the tables of a report. The calibration of the propagation changes the
 * bands, thus the records of a run are judged again after it. A record of the format `/1` is read
 * through `upgrade`.
 */
const RUN = process.env["KIND_LAB"] === "1";
const JUDGE = process.env["KIND_JUDGE"];
const GATE = process.env["KIND_ONLY"] === KIND_GATE_NAME;
const DISTRIBUTED = process.env["KIND_ONLY"] === DISTRIBUTIONS_NAME;
const STUDY = KIND_SELECTIONS.get(process.env["KIND_ONLY"] ?? "");
const ONLY = new RegExp(GATE || DISTRIBUTED || STUDY !== undefined ? "." : (process.env["KIND_ONLY"] ?? "."));
const OUT = process.env["KIND_OUT"] ?? fileURLToPath(new URL("../out/kind/", import.meta.url));
const ENVIRONMENTS = Number(process.env["KIND_ENVIRONMENTS"] ?? 2);
const BOUND = process.env["KIND_BOUND"] === undefined || process.env["KIND_BOUND"] === "" ? null : Number(process.env["KIND_BOUND"]);
const RUNS = process.env["KIND_RUNS"] === undefined || process.env["KIND_RUNS"] === "" ? null : Number(process.env["KIND_RUNS"]);
const MODES = (process.env["KIND_MODES"] ?? "iptables,ipvs,nftables,cilium").split(",").filter((mode) => mode !== "");
const [shard, of] = (process.env["KIND_SHARD"] ?? "0/1").split("/").map(Number) as [number, number];

const CATALOG: readonly KindCell[] = KIND_CATALOG;
const chosen: KindCell[] = shardOf(GATE ? kindGateCells(CATALOG) : DISTRIBUTED ? distributionCells(CATALOG) : (STUDY ?? CATALOG.filter((cell) => ONLY.test(cell.name))), shard, of).map((cell) =>
  RUNS === null || GATE ? cell : { ...cell, runs: RUNS },
);
const AMBIENT_WAITING = process.env["KIND_AMBIENT_WAITING"] ?? "";
/** This function gives why the runner cannot do a cell, or null when it can. */
const whyWaiting = (cell: KindCell): string | null => {
  if (!MODES.includes(cell.mode)) return process.env["KIND_WAITING"] ?? `the runner has no ${cell.mode} mode`;
  if (cell.mesh?.flavor === "ambient" && AMBIENT_WAITING !== "") return AMBIENT_WAITING;
  return null;
};
const selected = chosen.filter((cell) => whyWaiting(cell) === null);
const waiting = chosen.filter((cell) => whyWaiting(cell) !== null);

/** This function does cells on a distribution. Each distribution has an output folder of its own when a run has the two. */
const runOn = (cells: readonly KindCell[], distribution: Distribution, out: string): Promise<KindCellResult[]> => {
  mkdirSync(out, { recursive: true });
  // each raw record names the commit of this checkout, and if it had changes (SYS-101)
  const code = codeHere();
  return runKindCells(cells, {
    out,
    distribution,
    ...(code === undefined ? {} : { code }),
    log: (line) => console.log(line),
    environments: ENVIRONMENTS,
    ...(process.env["KIND_WORK"] === undefined ? {} : { work: process.env["KIND_WORK"] }),
    ...(process.env["KIND_IDLE"] === undefined ? {} : { idle: Number(process.env["KIND_IDLE"]) }),
    ...(BOUND === null ? {} : { bound: BOUND }),
    onPhase: kindPhases({ catalog: GATE || STUDY !== undefined ? process.env["KIND_ONLY"]! : "all" }),
  });
};

describe.skipIf(!RUN || !DISTRIBUTED)("the cells on the two distributions", () => {
  it(`runs ${selected.length} cells on kind and on k3s`, async () => {
    const results = new Map<Distribution, KindCellResult[]>();
    for (const distribution of DISTRIBUTIONS) results.set(distribution, await runOn(selected, distribution, join(OUT, distribution)));
    const [kind, k3s] = DISTRIBUTIONS.map((distribution) => results.get(distribution)!.map(distributionResult)) as [ReturnType<typeof distributionResult>[], ReturnType<typeof distributionResult>[]];
    const pairs = distributionPairs(kind, k3s);
    writeFileSync(join(OUT, "distributions.json"), `${JSON.stringify(pairs, null, 2)}\n`);
    console.log(distributionTable(pairs));
    // a cell that holds on one distribution is a finding. A cell with no counted run is not a comparison
    const empty = [...results].flatMap(([distribution, each]) => each.filter(({ verdict }) => verdict.counted === 0).map(({ cell, verdict }) => `${cell.name} on ${distribution}: ${verdict.why}`));
    expect(empty).toEqual([]);
  });
});

describe.skipIf(!RUN || !GATE || shard !== K3S_GATE_SHARD)("one cell of the gate, on k3s", () => {
  it(`gives counted runs of ${K3S_GATE_CELL}`, async () => {
    const cells = distributionCells(CATALOG).filter((cell) => cell.id === K3S_GATE_CELL);
    const results = await runOn(cells, "k3s", join(OUT, "k3s"));
    for (const { cell, verdict, manifests } of results) console.log(`${cell.name} on k3s: ${verdict.decision}, ${verdict.why}, ${JSON.stringify(manifests[0]?.cluster)}`);
    expect(results.map(({ cell, verdict }) => [cell.id, verdict.decision])).toEqual([[K3S_GATE_CELL, gateDecision(cells[0]!)]]);
  });
});

describe.skipIf(!RUN || DISTRIBUTED)("the kind catalogs, in kind", () => {
  it(`runs ${selected.length} cells`, async () => {
    mkdirSync(OUT, { recursive: true });
    // the held read takes the cells of this shard from this line, thus a runner that stops early leaves no gap (SYS-99)
    const selection = { only: process.env["KIND_ONLY"] ?? ".", shard: `${shard}/${of}`, names: chosen.map((cell) => cell.name) };
    writeFileSync(join(OUT, "selection.ndjson"), `${JSON.stringify(selection)}\n`);
    for (const cell of waiting) {
      const why = whyWaiting(cell)!;
      const line = { id: cell.id, name: cell.name, mode: cell.mode, trigger: cell.trigger.kind, prediction: cell.prediction.kind, decision: "waiting", why };
      appendFileSync(join(OUT, "summary.ndjson"), `${JSON.stringify(line)}\n`);
      console.log(`${cell.name}: waiting, ${why}`);
    }
    const results = await runOn(selected, "kind", OUT);
    for (const result of results) console.log(`${result.cell.name}: ${result.verdict.decision}, ${result.verdict.why}`);
    expect(results.length).toBe(selected.length);
    if (STUDY !== undefined) {
      // a record that does not pin its programs is not a record of a study, as in the runner of the cells
      const problems = results.flatMap(({ cell, manifests }) => kindRecordProblems({ code: codeHere(), manifests }).map((why) => `${cell.name}: ${why}`));
      expect(problems).toEqual([]);
    }
    if (GATE) {
      // the gate holds the rig: each cell runs, counts a run and gives the decision of its prediction (gateDecision)
      expect(waiting.map((cell) => cell.name)).toEqual([]);
      const wrong = results.filter(({ cell, verdict }) => verdict.counted === 0 || verdict.decision !== gateDecision(cell));
      expect(wrong.map(({ cell, verdict }) => `${cell.name}: ${verdict.decision}, ${verdict.why}`)).toEqual([]);
    }
  });

  // one shard of the gate does it: the cell of a router and the cell of a proxy have one code on the two tiers, and the same verdict
  it.skipIf(!GATE || shard !== tierShard(kindGateCells(CATALOG), of))("gives the same verdict for a hop on Docker and on pods", async () => {
    const registry = tierRegistry({ log: (line) => console.log(line) });
    const answers: { readonly cell: string; readonly agree: boolean; readonly tiers: readonly { readonly decision: string; readonly readings: number }[] }[] = [];
    for (const { name } of TIER_CELLS) {
      const answer = (await outputValue(await invokePath(["lab", "tiers", "compare"], { cell: name }, { registry }))) as (typeof answers)[number];
      answers.push(answer);
      console.log(JSON.stringify(answer));
      writeFileSync(join(OUT, "tiers.json"), `${JSON.stringify(answers, null, 2)}\n`);
    }
    expect(answers.map(({ cell, agree, tiers }) => [cell, agree, ...tiers.map((tier) => tier.decision)])).toEqual(TIER_CELLS.map((cell) => [cell.name, true, "holds", "holds"]));
    // the reader of the resources reads the cgroup of the target on each tier
    for (const { tiers } of answers) for (const tier of tiers) expect(tier.readings).toBeGreaterThan(0);
  });

  // one shard of the gate opens each network of the harness on pods, and holds each case against the law of the network
  it.skipIf(!GATE || shard !== networkShard(kindGateCells(CATALOG), of))("gives the reach of the law for each case of a network on pods", async () => {
    const records: unknown[] = [];
    const registry = networkRegistry({ log: (line) => console.log(line), onRecord: (record) => records.push(record) });
    const answer = (await outputValue(await invokePath(["lab", "network", "cases"], {}, { registry }))) as { readonly agree: boolean; readonly cases: readonly { readonly problems: readonly string[] }[] };
    writeFileSync(join(OUT, "networks.json"), `${JSON.stringify({ ...answer, records }, null, 2)}\n`);
    console.log(JSON.stringify(answer));
    expect(answer.cases.flatMap((each) => each.problems)).toEqual([]);
    expect(answer.agree).toBe(true);
  });
});

/** the files of the raw records under a folder, in each folder of an artifact, without the partial records */
const recordsUnder = (folder: string): string[] =>
  readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    if (statSync(path).isDirectory()) return name === "partial" ? [] : recordsUnder(path);
    return name.endsWith(".json") ? [path] : [];
  });

describe.skipIf(JUDGE === undefined)("the kind records, judged again", () => {
  it("judges each record with the cell of the catalog of the same name", () => {
    const judged: Judged[] = [];
    for (const file of recordsUnder(JUDGE!)) {
      const data = JSON.parse(readFileSync(file, "utf8")) as { format?: string };
      if (data.format !== FORMAT && data.format !== FORMAT_V1) continue;
      const record = upgrade(data as KindCellRecord | KindCellRecordV1);
      const cell = CATALOG.find((each) => each.name === record.cell.name);
      if (cell === undefined || !ONLY.test(cell.name)) continue;
      judged.push({ cell, runs: record.runs, verdict: judgeKind(cell, record.runs) });
    }
    judged.sort((a, b) => CATALOG.indexOf(a.cell) - CATALOG.indexOf(b.cell));
    writeFileSync(
      join(JUDGE!, "summary.judged.ndjson"),
      judged
        .map(({ cell, verdict }) =>
          JSON.stringify({ id: cell.id, name: cell.name, decision: verdict.decision, counted: verdict.counted, voided: verdict.voided, failed: verdict.failed, median: verdict.median, why: verdict.why }),
        )
        .join("\n") + "\n",
    );
    const report = [
      cellsTable(judged),
      "",
      ...judged.filter((one) => one.cell.calibrates).map((each) => `${each.cell.mode} ${JSON.stringify(calibrationOf(each))}`),
      "",
      ...judged.filter((one) => one.verdict.decision === "fails").map((each) => `${each.cell.name}: ${each.verdict.why}`),
    ].join("\n");
    writeFileSync(join(JUDGE!, "report.md"), `${report}\n`);
    console.log(report);
    expect(judged.length).toBeGreaterThan(0);
  });
});
