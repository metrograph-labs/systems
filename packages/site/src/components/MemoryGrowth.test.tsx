import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { newestCopy } from "../lib/newest-copy.ts";
import { MEMORY_PRESETS } from "../model/lenses/memory.ts";
import MemoryGrowth from "./MemoryGrowth.tsx";
import MemoryResults from "./MemoryResults.tsx";
import type { QueueCopy } from "./QueueResults.tsx";

const copy = (ranAt: string): QueueCopy => ({
  ranAt,
  workflows: [1],
  kernel: "7.0.0",
  hz: 1000,
  cells: [
    {
      id: "MEM.1",
      name: "a name",
      why: null,
      result: { decision: "holds", counted: 1, voided: 0, why: "each run", voids: null, first: null, terms: [{ term: "the most slack that a step uses", unit: "s", low: 0, high: 0.02, values: [0.0012], median: 0.0012, inside: true }] },
    },
  ],
});

describe("the page of the memory", () => {
  it("draws each layer, the limit and each preset", () => {
    const html = renderToStaticMarkup(<MemoryGrowth />);
    for (const preset of MEMORY_PRESETS) expect(html).toContain(preset.label);
    expect(html.match(/class="mg-layer/g)).toHaveLength(3);
    expect(html).toContain("memory.max 200 MiB");
    // a program that the OOM killer takes keeps its name in the chart
    expect(html).toMatch(/class="mg-name"[^>]*>app</);
    expect(html).not.toContain("NaN");
  });

  it("has a named control for the page cache, the reclaim, the pressure stall and the OOM killer", () => {
    const html = renderToStaticMarkup(<MemoryGrowth />);
    for (const name of ["Page cache at the start", "Files that the reclaim cannot free", "Pressure stall that tells a monitor", "What the OOM killer takes"]) expect(html).toContain(`aria-label="${name}"`);
  });

  it("draws the files of a tmpfs only when the cgroup has them", () => {
    expect(renderToStaticMarkup(<MemoryGrowth />)).not.toContain("mg-tmpfs");
    expect(renderToStaticMarkup(<MemoryGrowth start="tmpfs" />)).toContain("mg-layer mg-tmpfs");
  });

  it("shows the newest copy, or says that the cells have no record", () => {
    expect(newestCopy({})).toBeNull();
    expect(newestCopy({ "../data/memory-2027-01-02.json": copy("2027-01-02"), "../data/memory-2026-12-30.json": copy("2026-12-30") })?.ranAt).toBe("2027-01-02");
    expect(renderToStaticMarkup(<MemoryResults copy={null} />)).toContain("have no record yet");
    expect(renderToStaticMarkup(<MemoryResults copy={copy("2027-01-02")} />)).toContain("1.2 ms");
  });
});
