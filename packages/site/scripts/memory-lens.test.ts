/**
 * The lenses of the memory agree with the cells MEM.1 to MEM.5. Each preset of a cell has the limits and the
 * programs of the cell. Each charge of the page is inside the band of its step in the cell, with its count of
 * events. The OOM killer of the page takes the task that the cell names. The cells take the HZ of their
 * catalog, thus the presets take it here too.
 */
import { memcgThrottle } from "@mark1russell7/algebra";
import { quantity, valueIn } from "@mark1russell7/quantity";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { HZ } from "../../cells/src/catalog.ts";
import { BASE_PAGES, MEMORY_SPECS, victimOf, type MemorySpec } from "../../cells/src/memory.ts";
import { stepBand } from "../../harness/src/index.ts";
import { controlsOf, lanesOf } from "../src/model/lens.ts";
import { BATCH, MEMORY_DEFAULTS, MEMORY_LENSES, MEMORY_PRESETS, OTHER_PAGES, PAGE, headlineOf, memoryModel, usageOf, type MemorySettings } from "../src/model/lenses/memory.ts";

const presetOf = (spec: MemorySpec): MemorySettings => {
  const preset = MEMORY_PRESETS.find((p) => p.cell === spec.plan);
  if (preset === undefined) throw new Error(`no preset for the cell ${spec.plan}`);
  return { ...preset.settings, hz: HZ };
};
const story = (id: string): MemorySettings => MEMORY_PRESETS.find((p) => p.id === id)!.settings;
const pages = (size: { readonly value: number; readonly unit: string }): number => valueIn(size as never, "B") / PAGE;
const lanes = (settings: MemorySettings) => lanesOf(Object.values(MEMORY_LENSES), settings);
const verdicts = (settings: MemorySettings) => Object.fromEntries(lanes(settings).map((lane) => [lane.id, lane.verdict]));
const MiB = (value: number) => quantity(value, "MiB");

const throttles = MEMORY_SPECS.flatMap((spec) => (spec.law.kind === "throttle" ? [{ spec, law: spec.law }] : []));
const ooms = MEMORY_SPECS.flatMap((spec) => (spec.law.kind === "oom" ? [{ spec, law: spec.law }] : []));

describe("the lenses of the memory and the cells", () => {
  it("has one preset for each cell, with the limits of the cell and no page cache", () => {
    expect(MEMORY_PRESETS.flatMap((p) => (p.cell === null ? [] : [p.cell]))).toEqual(MEMORY_SPECS.map((spec) => spec.plan));
    expect(OTHER_PAGES).toBe(BASE_PAGES);
    for (const spec of MEMORY_SPECS) {
      const settings = presetOf(spec);
      expect([pages(settings.memoryHigh), pages(settings.memoryMax), pages(settings.pageCache)]).toEqual([spec.law.limits.high ?? 0, spec.law.limits.max ?? 0, 0]);
    }
  });

  it.each(throttles.map((each) => [each.spec.plan, each] as const))("%s: the growth ends at the usage of the cell, and each sleep is inside its band", (_, { spec, law }) => {
    const settings = presetOf(spec);
    const model = memoryModel(settings);
    expect(usageOf(model.points.at(-1)!)).toBe(law.until);
    const touch = 0.0025;
    // the sleeps of the page start at the first charge that the law of the cell puts to sleep
    expect(model.sleeps[0]!.usage).toBeGreaterThanOrEqual(law.sleepFrom);
    expect(model.sleeps[0]!.usage).toBeLessThan(law.sleepFrom + law.batch);
    for (const sleep of model.sleeps) {
      const { band } = stepBand(law, sleep.usage);
      expect(sleep.length + touch).toBeGreaterThanOrEqual(valueIn(band.low, "s"));
      expect(sleep.length + touch).toBeLessThanOrEqual(valueIn(band.high, "s"));
    }
    expect(model.sleeps.at(-1)!.length).toBe(2);
    // the whole growth agrees with the law: a charge that sleeps has 17 events `high`, and each other one above the limit has 1
    const whole = memcgThrottle([{ usage: OTHER_PAGES, high: law.limits.high! }], Math.ceil(pages(settings.programs[0]!.size) / BATCH), HZ, BATCH);
    expect([model.highEvents, model.sleeps.length]).toEqual([whole.high, whole.sleeps]);
    expect(model.stall).toBeCloseTo(whole.jiffies / HZ, 9);
  });

  it.each(ooms.map((each) => [each.spec.plan, each] as const))("%s: the OOM killer takes the task of the cell, and the others hold their pages", (_, { spec, law }) => {
    const settings = presetOf(spec);
    const model = memoryModel(settings);
    expect(settings.programs.map((program) => ({ name: program.name, pages: pages(program.size), adj: program.adj }))).toEqual(law.tasks.map(({ name, pages: size, adj }) => ({ name, pages: size, adj })));
    expect(model.outcomes).toEqual(law.tasks.map((task) => task.outcome));
    expect(model.kills).toHaveLength(law.kills);
    expect(model.points.at(-1)!.rss).toEqual(law.tasks.map((task) => (task.outcome === "killed" ? 0 : task.pages)));
    expect(model.sleeps).toHaveLength(0);
  });

  it("agrees with the cells on the first victim of random programs", () => {
    const program = fc.record({ pages: fc.integer({ min: 9_000, max: 30_000 }), adj: fc.constantFrom(-1000, -500, 0, 300) });
    fc.assert(
      fc.property(fc.tuple(program, program, program), (given) => {
        const tasks = given.map((task, index) => ({ name: "abc"[index]!, ...task }));
        const before = tasks[0]!.pages + tasks[1]!.pages;
        // the cells let the last task meet the limit
        fc.pre(before + BASE_PAGES <= 51_200 && before + BASE_PAGES + tasks[2]!.pages > 51_200);
        const programs = tasks.map((task) => ({ name: task.name, size: quantity(task.pages * PAGE, "B"), adj: task.adj }));
        const first = memoryModel({ ...presetOf(ooms[0]!.spec), programs }).kills[0];
        expect(first?.victim ?? undefined).toBe(victimOf(tasks, BASE_PAGES));
      }),
      { seed: 123, numRuns: 200 },
    );
  });
});

describe("the memory of a cgroup", () => {
  it("never holds more than memory.max, frees no more cache than it has, and does not go back in time", () => {
    const settings = fc.record({
      programs: fc.array(fc.record({ name: fc.constant("p"), size: fc.integer({ min: 1, max: 120 }).map(MiB), adj: fc.integer({ min: -1000, max: 1000 }) }), { minLength: 1, maxLength: 3 }),
      pace: fc.constant(quantity(100, "MiB/s")),
      pageCache: fc.integer({ min: 0, max: 80 }).map(MiB),
      tmpfs: fc.integer({ min: 0, max: 80 }).map(MiB),
      oomGroup: fc.boolean(),
      psiTrigger: fc.integer({ min: 0, max: 1000 }).map((value) => quantity(value, "ms")),
      memoryHigh: fc.constantFrom(0, 40, 90).map(MiB),
      memoryMax: fc.constantFrom(0, 60, 100).map(MiB),
      hz: fc.constantFrom(100, 250, 1000),
    });
    fc.assert(
      fc.property(settings, (given) => {
        const model = memoryModel(given);
        if (model.max !== null) expect(model.peak).toBeLessThanOrEqual(model.max);
        expect(model.points.every((point, index) => point.cache >= 0 && (index === 0 || point.t >= model.points[index - 1]!.t))).toBe(true);
        expect(model.points[0]!.cache - model.points.at(-1)!.cache).toBe(model.freed);
        expect(model.worst).toBeLessThanOrEqual(Math.min(10, model.stall) + 1e-9);
        // each sleep of the kernel has its cap, and a sleep comes only with no cache to free
        expect(model.sleeps.every((sleep) => sleep.length > 0.01 && sleep.length <= 2)).toBe(true);
        if (model.sleeps.length > 0) expect(model.points.at(-1)!.cache).toBe(0);
      }),
      { seed: 123, numRuns: 60 },
    );
  });

  it("gives the sign of the pressure only with memory.high below memory.max", () => {
    expect(verdicts(MEMORY_DEFAULTS)).toEqual({ programs: "silent", cache: "detects", throttle: "silent", pressure: "silent", oom: "detects" });
    expect(verdicts(story("soft"))).toEqual({ programs: "silent", cache: "detects", throttle: "detects", pressure: "detects", oom: "detects" });
    expect(verdicts(story("cache"))).toEqual({ programs: "silent", cache: "detects", throttle: "silent", pressure: "silent", oom: "silent" });
  });

  it("gives the times of the text of the page", () => {
    const alone = memoryModel(MEMORY_DEFAULTS);
    const soft = memoryModel(story("soft"));
    expect(alone.kills[0]!.t).toBeCloseTo(3.85, 2);
    expect(soft.kills[0]!.t).toBeCloseTo(25.24, 2);
    expect(soft.kills[0]!.t - soft.sleeps[0]!.t).toBeCloseTo(21.75, 2);
    expect(headlineOf(MEMORY_DEFAULTS)).toContain("the OOM killer takes app");
    expect(headlineOf(story("cache"))).toContain("No program sleeps");
  });

  it("ends each program with the parent when no program can go", () => {
    const programs = ["a", "b"].map((name) => ({ name, size: MiB(150), adj: -1000 }));
    const model = memoryModel({ ...MEMORY_DEFAULTS, programs });
    expect(model.kills).toHaveLength(1);
    expect(model.kills[0]!.victim).toBeNull();
    expect(model.outcomes).toEqual(["killed", "killed"]);
    expect(headlineOf({ ...MEMORY_DEFAULTS, programs })).toContain("the parent of the container");
  });

  it("keeps the files of a tmpfs, thus a program fits with page cache and not with a tmpfs of the same size", () => {
    const { settings } = MEMORY_PRESETS.find((p) => p.id === "tmpfs")!;
    const model = memoryModel(settings);
    expect(model.kills).toHaveLength(1);
    expect([model.freed, model.reclaim]).toEqual([0, null]);
    expect(model.points.every((point) => point.tmpfs === pages(settings.tmpfs))).toBe(true);
    expect(memoryModel({ ...settings, pageCache: settings.tmpfs, tmpfs: MiB(0) }).kills).toEqual([]);
    expect(lanes(settings).find((lane) => lane.id === "cache")).toMatchObject({ verdict: "silent", summary: expect.stringContaining("cannot free the 60 MiB of the tmpfs") });
    // the files of the tmpfs fit under the limit, as the page cache does
    expect(memoryModel({ ...settings, tmpfs: MiB(400) }).peak).toBeLessThanOrEqual(pages(settings.memoryMax));
  });

  it("ends one task, or each task of the cgroup with memory.oom.group", () => {
    const { settings } = MEMORY_PRESETS.find((p) => p.id === "group")!;
    const group = memoryModel(settings);
    const one = memoryModel({ ...settings, oomGroup: false });
    expect(one.outcomes).toEqual(["killed", "held"]);
    expect(group.outcomes).toEqual(["killed", "killed"]);
    expect([group.kills[0]!.t, group.kills[0]!.victim, group.kills[0]!.whole]).toEqual([one.kills[0]!.t, one.kills[0]!.victim, true]);
    expect(headlineOf(settings)).toContain("takes app and each other task of the cgroup");
  });

  it("tells the monitor when the stall of 1 s reaches its trigger, and not with a trigger that is off or too large", () => {
    const soft = story("soft");
    const triggered = (limit: number) => memoryModel({ ...soft, psiTrigger: quantity(limit, "ms") }).triggered;
    const { sleeps, kills } = memoryModel(soft);
    const stallBefore = (at: number): number => sleeps.reduce((total, sleep) => total + Math.max(0, Math.min(at, sleep.t + sleep.length) - Math.max(at - 1, sleep.t)), 0);
    for (const limit of [10, 150, 500, 900]) {
      const at = triggered(limit)!;
      expect(stallBefore(at)).toBeCloseTo(limit / 1_000, 6);
      // no earlier time has the stall
      expect(Math.max(...sleeps.filter((sleep) => sleep.t + sleep.length < at).map((sleep) => stallBefore(sleep.t + sleep.length)), 0)).toBeLessThan(limit / 1_000 + 1e-9);
      expect(at).toBeLessThan(kills[0]!.t);
    }
    expect(triggered(0)).toBeNull();
    expect(memoryModel(MEMORY_DEFAULTS).triggered).toBeNull();
    const marks = lanes(soft).find((lane) => lane.id === "pressure")!.marks.map((mark) => mark.label);
    expect(marks).toEqual(["The first stall in memory.pressure", "The trigger of the monitor is true"]);
  });

  it("warns when the page cache does not fit, and when memory.max is off", () => {
    const warning = (settings: MemorySettings, id: string) => lanes(settings).find((lane) => lane.id === id)?.warning;
    expect(warning(MEMORY_DEFAULTS, "cache")).toBeNull();
    expect(warning({ ...MEMORY_DEFAULTS, pageCache: MiB(300) }, "cache")).toContain("does not fit");
    expect(warning({ ...MEMORY_DEFAULTS, tmpfs: MiB(400) }, "cache")).toMatch(/^A tmpfs of 400 MiB does not fit .* A page cache of 60 MiB does not fit/);
    expect(warning(MEMORY_DEFAULTS, "oom")).toBeNull();
    expect(warning({ ...MEMORY_DEFAULTS, memoryMax: MiB(0) }, "oom")).toContain("fills the host");
  });

  it("shows each knob of the settings on one lens", () => {
    const shown = [...controlsOf<MemorySettings>(Object.values(MEMORY_LENSES)).values()].flat();
    expect([...shown].sort()).toEqual(Object.keys(MEMORY_DEFAULTS).sort());
  });
});
