import { describe, expect, it } from "vitest";
import { ALL } from "./all.ts";
import { CELLS } from "./catalog.ts";
import { REFRESHES } from "./refresh.ts";
import { LEVELS, STAGE_0, STAGE_0_CELLS } from "./stage0.ts";

const cell = (name: string) => {
  const found = STAGE_0_CELLS.find((each) => each.name === `${STAGE_0}${name}`);
  if (found === undefined) throw new Error(`no cell ${name}`);
  return found;
};

describe("the cells of stage 0", () => {
  it("are the two reference cells at each level, with 30 runs each", () => {
    expect(STAGE_0_CELLS.map((each) => each.name.slice(STAGE_0.length))).toEqual([
      ...LEVELS.map((level) => `reset on the next send ×${level}`),
      ...LEVELS.map((level) => `scaled keepalive ×${level}`),
    ]);
    for (const each of STAGE_0_CELLS) expect(each.runs, each.name).toBe(30);
  });

  it("fill each level: as many environments as operate at the same time, and two at least", () => {
    expect(STAGE_0_CELLS.map((each) => [each.concurrency, each.environments])).toEqual([[1, 2], [4, 4], [8, 8], [1, 2], [4, 4], [8, 8]]);
  });

  it("time a reset from the send of the client, with no timer in the path", () => {
    expect(cell("reset on the next send ×4")).toMatchObject({
      fault: "rst",
      probe: { mode: "inflight", keepalive: false },
      prediction: { detects: true, timer: "rx.rst", errno: "ECONNRESET", from: "request-sent", low: { value: 0 }, high: { value: 0.001 } },
    });
  });

  it("take the keepalive of T01, thus the algebra gives its prediction", () => {
    const planned = CELLS.find((each) => each.name === "T01 client idle, blackhole")!;
    const { name, runs, environments, concurrency } = cell("scaled keepalive ×8");
    expect(cell("scaled keepalive ×8")).toEqual({ ...planned, name, runs, environments, concurrency });
  });

  it("are in the catalogs and in a round of the refresh, with no δ_abs of their own", () => {
    const names = STAGE_0_CELLS.map((each) => each.name);
    expect(ALL.filter((each) => names.includes(each.name))).toHaveLength(6);
    expect(REFRESHES.find((each) => each.page === "results/calibration/index.html")?.cells).toBe(STAGE_0_CELLS);
    for (const each of STAGE_0_CELLS) expect(each.noise, each.name).toBeUndefined();
  });
});
