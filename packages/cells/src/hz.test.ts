import type { KernelRecord, Run } from "@mark1russell7/harness";
import { describe, expect, it } from "vitest";
import { ALL } from "./all.ts";
import { BorderError, CELLS, cellsAt, DESIGN_HZ, HZ, predict, REFUSED } from "./catalog.ts";
import { HZ_ARMS, HZ_CELLS, HZ_CROSSINGS, HZ_RUNS_MIN, type HzArm, hzArmOf, hzBand, hzProblems } from "./hz.ts";

const KERNEL = "6.18.60";
const IDLE = { "HZ.5": 5, "HZ.6": 6 } as const;

/** This function gives the granularity of the wheel for a wait, in jiffies: the levels of kernel/time/timer.c. */
const granularity = (jiffies: number): number => (jiffies < 63 ? 1 : jiffies < 504 ? 8 : jiffies < 4032 ? 64 : 512);

/** This function gives the time of a run from the wheel: each wait ends at the next multiple of its granularity. */
const timeAt = (hz: number, idle: number, phase: number): number => {
  let jiffy = phase;
  for (const wait of [idle, 1]) {
    const grain = granularity(wait * hz);
    jiffy = (Math.floor((jiffy + wait * hz) / grain) + 1) * grain;
  }
  return (jiffy - phase) / hz;
};

/** This function gives an arm of 11 runs from a wheel at `from`, with phases that divide the largest granularity evenly. */
const armOf = (hz: number, from = hz): HzArm => {
  const times = (idle: number) => Array.from({ length: HZ_RUNS_MIN }, (_, index) => timeAt(from, idle, Math.floor((index * 512) / HZ_RUNS_MIN)));
  return { kernel: KERNEL, hz, times: { "HZ.5": times(5), "HZ.6": times(6) } };
};
const ARMS = HZ_ARMS.map((hz) => armOf(hz));

/** This function gives a run whose keepalive closes the connection `seconds` after the last segment, with `lost` records. */
const runOf = (seconds: number, lost = 0): Run => {
  const start = 1e12;
  const local = "10.0.0.2:40000";
  const kernel = (ev: string, mono: number, more: Partial<KernelRecord> = {}): KernelRecord => ({ ev, mono, cookie: 7, netns: 1, src: local, dst: "10.0.0.3:6379", err: 0, ...more });
  const end = start + seconds * 1e9;
  return {
    environment: 0,
    index: 0,
    events: [
      { ev: "connected", t: start - 2e6, local },
      { ev: "sent", t: start - 1e6 },
      { ev: "ready", t: start },
      { ev: "error", t: end + 1e5, errno: "ETIMEDOUT" },
    ],
    fault: { t0: start + 1e8, t1: start + 2e8 },
    kernel: [kernel("rx", start), kernel("probe", end - 1e9, { what: "keepalive" }), kernel("error", end, { err: 110 })],
    netns: 1,
    targetNetns: 2,
    lost,
  };
};

describe("the cells of the jiffy terms", () => {
  it("are in the list of all cells, as an idle blackhole with one probe", () => {
    expect(HZ_CELLS.map((cell) => cell.name)).toEqual(["HZ.5 client idle, blackhole, one probe after 5 s", "HZ.6 client idle, blackhole, one probe after 6 s"]);
    for (const cell of HZ_CELLS) {
      expect(ALL.map((each) => each.name)).toContain(cell.name);
      expect(cell.runs).toBe(HZ_RUNS_MIN);
    }
  });

  // These bands are the prediction of docs/S7.md. They came before the first run.
  it.each([
    ["HZ.5", 100, 5.99, 6.16],
    ["HZ.5", 250, 5.996, 6.288],
    ["HZ.5", 1000, 5.999, 6.576],
    ["HZ.6", 100, 6.99, 7.72],
    ["HZ.6", 250, 6.996, 7.288],
    ["HZ.6", 1000, 6.999, 7.576],
  ] as const)("%s at HZ %i ends in %f s to %f s", (id, hz, low, high) => {
    expect(hzBand(id, hz)).toEqual({ low, high });
  });

  it("holds the time of the wheel at each phase of its largest level", () => {
    for (const hz of HZ_ARMS) {
      for (const id of ["HZ.5", "HZ.6"] as const) {
        const { low, high } = hzBand(id, hz);
        const times = Array.from({ length: 512 }, (_, phase) => timeAt(hz, IDLE[id], phase));
        expect(Math.min(...times)).toBeGreaterThan(low);
        expect(Math.max(...times)).toBeLessThanOrEqual(high + 1e-9);
      }
    }
  });

  it("crosses each narrow band with a probability of 0.4 or more in one run", () => {
    for (const { cell, wide, narrow } of HZ_CROSSINGS) {
      const edge = hzBand(cell, narrow).high;
      const late = Array.from({ length: 512 }, (_, phase) => timeAt(wide, IDLE[cell], phase)).filter((time) => time > edge);
      expect(late.length / 512, `${cell} at HZ ${wide} against ${narrow}`).toBeGreaterThanOrEqual(0.4);
    }
  });
});

describe("the comparison of the arms", () => {
  it("holds for three arms of the wheel", () => {
    expect(hzProblems(ARMS)).toEqual([]);
  });

  it("refuses three arms with one wheel: no arm ends after the narrow band", () => {
    const problems = hzProblems(HZ_ARMS.map((hz) => armOf(hz, 250)));
    expect(problems.filter((each) => each.includes("no run at"))).toEqual([
      "HZ.5: no run at HZ 1000 ended after 6.288 s, the end of the band at HZ 250",
      "HZ.6: no run at HZ 1000 ended after 7.288 s, the end of the band at HZ 250",
      "HZ.6: no run at HZ 100 ended after 7.288 s, the end of the band at HZ 250",
    ]);
    expect(problems.some((each) => each.startsWith("HZ.5 at HZ 100: a run took"))).toBe(true);
  });

  it("refuses a missing arm, an arm with no counted run, two kernels and another HZ", () => {
    expect(hzProblems(ARMS.slice(1))).toContain("HZ.5 at HZ 100 has 0 counted runs, not 11 or more");
    expect(hzProblems([...ARMS.slice(1), { kernel: KERNEL, hz: 100, times: { "HZ.5": [], "HZ.6": [] } }])).toContain("HZ.6 at HZ 100 has 0 counted runs, not 11 or more");
    expect(hzProblems([...ARMS, { ...armOf(100), kernel: "6.12.1" }])).toContain("the arms have the kernels 6.18.60, 6.12.1: compare the arms of one kernel");
    expect(hzProblems([...ARMS, { ...armOf(100), hz: 300 }])).toContain("an arm has HZ 300, not one of 100, 250, 1000");
  });

  it("reads the kernel and the HZ of an arm from its manifests, and refuses a mix", () => {
    const record = (hz: number) => ({ format: "loom.cell-record/1", cell: HZ_CELLS[0]!, manifests: [{ kernel: KERNEL, substrate: { hz } as never }], runs: [] });
    expect(hzArmOf([record(100)])).toEqual({ kernel: KERNEL, hz: 100, times: { "HZ.5": [], "HZ.6": [] } });
    expect(() => hzArmOf([record(100), record(250)])).toThrow("an arm has one kernel and one HZ, not 6.18.60 and 100, 250");
    expect(() => hzArmOf([])).toThrow("not no kernel and no HZ");
  });
});

describe("the times of an arm", () => {
  it("come from the counted runs of each cell, with no time of a void run", () => {
    const record = (index: number, runs: readonly Run[]) => ({ format: "loom.cell-record/1", cell: HZ_CELLS[index]!, manifests: [{ kernel: KERNEL, substrate: { hz: 100 } as never }], runs });
    const { times } = hzArmOf([record(0, [runOf(6.08), runOf(9, 3), runOf(6.12)]), record(1, [runOf(7.5)])]);
    expect(times["HZ.5"]).toHaveLength(2);
    expect(times["HZ.5"][0]).toBeCloseTo(6.08, 6);
    expect(times["HZ.5"][1]).toBeCloseTo(6.12, 6);
    expect(times["HZ.6"]).toHaveLength(1);
    expect(times["HZ.6"][0]).toBeCloseTo(7.5, 6);
  });
});

describe("a catalog at another HZ", () => {
  const stall = { name: "a 3.5 s stall", fault: "stall", manifestation: "blackhole", observer: "client", mode: "inflight", stall: 3.5 } as const;

  // At HZ 100, the fourth firing can come 3.5 s after the send. The import of the whole catalog failed on this cell.
  it("leaves out a stall on a border at HZ 100, with its reason", () => {
    expect(() => predict(stall, 100)).toThrow(BorderError);
    expect(cellsAt([stall], (spec) => ({ ...CELLS[0]!, prediction: predict(spec, 100) }), 100)).toEqual({
      cells: [],
      refused: ["a 3.5 s stall: the stall ends in the bounds of firing 4"],
    });
  });

  it("throws on that border at each HZ of the design, and on each other error at each HZ", () => {
    const border = (): never => {
      throw new BorderError("on a border");
    };
    const other = (): never => {
      throw new Error("another error");
    };
    for (const hz of DESIGN_HZ) expect(() => cellsAt([stall], border, hz)).toThrow("on a border");
    expect(() => cellsAt([stall], other, 100)).toThrow("another error");
  });

  it("leaves nothing out at the HZ of the design", () => {
    if (DESIGN_HZ.includes(HZ)) expect(REFUSED).toEqual([]);
    else expect(REFUSED.length).toBeGreaterThan(0);
  });
});
