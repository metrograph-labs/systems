import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LAB_CELLS, presetsOf } from "../components/DetectionLab.tsx";
import faults from "../data/faults-2026-12-10.json";
import { detection } from "../model/linux.ts";
import { DETECTION_RUNS } from "./detection-runs.ts";

describe("the measured runs of the detection lab", () => {
  it("are the counted runs of the four cells, at the HZ of their kernel", () => {
    expect(DETECTION_RUNS.hz).toBe(faults.hz);
    expect(DETECTION_RUNS.cells.map((cell) => cell.name)).toEqual(Object.values(LAB_CELLS));
    for (const cell of DETECTION_RUNS.cells) {
      const copy = faults.cells.find((each) => each.name === cell.name)!;
      expect(cell.runs, cell.name).toHaveLength(copy.verdict.counted);
    }
  });

  it("have a preset each, and the lab gives the prediction that the copy has", () => {
    const presets = presetsOf(DETECTION_RUNS.hz).filter((preset) => preset.cell !== null);
    expect(presets.map((preset) => preset.cell)).toEqual(Object.values(LAB_CELLS));
    for (const preset of presets) {
      const { prediction } = faults.cells.find((each) => each.name === preset.cell)!;
      const { bounds } = detection(preset.knobs, preset.situation, true);
      // a frozen process has no band: no timer of TCP fires
      const [low, high] = bounds === null ? [null, null] : [(bounds.duration - bounds.early) / 1000, (bounds.duration + bounds.late) / 1000].map((time) => Number(time.toFixed(3)));
      expect([low, high], preset.cell ?? "").toEqual([prediction.low, prediction.high]);
    }
  });

  it("reach the page and the home page as a property, thus no script loads the copy", () => {
    for (const page of ["index.mdx", "lab/detection.mdx"]) expect(readFileSync(new URL(`../content/docs/${page}`, import.meta.url), "utf8"), page).toContain("<DetectionLab client:visible measured={DETECTION_RUNS} />");
    for (const component of ["DetectionLab", "Calibration"]) expect(readFileSync(new URL(`../components/${component}.tsx`, import.meta.url), "utf8"), component).not.toMatch(/from "[^"]*\/data\//);
  });
});
