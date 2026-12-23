import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { invokePath, outputValue } from "@procedures/client";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { shareRegistry } from "./shares.ts";

/** This folder is the source of the core package of the broker. The workflow Shares gives it. With no folder, the runs of the broker are skipped. */
const FOLDER = process.env["ROOMS_CORE"];

/** This time is the limit of a test with full sweeps, in ms. */
const SWEEP_LIMIT = 120_000;

interface Sweep {
  readonly runs: number;
  readonly broken: Readonly<Record<"sum" | "silence" | "slot", number>>;
  readonly stuck: number;
  readonly first: unknown;
}

describe.skipIf(FOLDER === undefined)("the lab of the memory shares with a real broker (SYS-169)", () => {
  it("passes the broker against each plan, and fails it when a box does not follow a rule", { timeout: SWEEP_LIMIT }, async () => {
    // a static import adds the adapter to the coverage of each run, also of a run that has no broker
    const { loadRooms, roomBrokers } = await import("../targets/headroom-rooms/rooms.ts");
    const rooms = await loadRooms(FOLDER!);
    const capture = captureTelemetry();
    try {
      const registry = shareRegistry({
        brokers: { rooms: roomBrokers(rooms), "rooms-no-silence": roomBrokers(rooms, ["silence"]), "rooms-no-call": roomBrokers(rooms, ["call"]) },
        meter: capture.meterProvider.getMeter("test"),
        tracer: capture.tracerProvider.getTracer("test"),
      });
      const sweep = async (brokers: string) => (await outputValue(await invokePath(["lab", "shares", "sweep"], { brokers }, { registry }))) as Sweep;
      const real = await sweep("rooms");
      expect(real).toMatchObject({ broken: { sum: 0, silence: 0, slot: 0 }, stuck: 0, first: null });
      expect(real.runs).toBeGreaterThan(3_000);
      const noSilence = await sweep("rooms-no-silence");
      for (const check of ["sum", "silence", "slot"] as const) expect(noSilence.broken[check], check).toBeGreaterThan(0);
      expect((await sweep("rooms-no-call")).broken.silence).toBeGreaterThan(0);
      expect((await capture.spans()).map((span) => span.attributes["lab.shares.brokers"])).toEqual(["rooms", "rooms-no-silence", "rooms-no-call"]);
    } finally {
      await capture.shutdown();
    }
  });
});

describe("the workflow Shares", () => {
  const workflow = readFileSync(new URL("../../../.github/workflows/shares.yml", import.meta.url), "utf8");

  it("gives the source of the broker, at a commit, to this test", () => {
    expect(workflow).toMatch(/repository: mark1russell7\/headroom\n\s+ref: [0-9a-f]{40}\n\s+path: headroom\n/);
    expect(workflow).toContain("ROOMS_CORE: ${{ github.workspace }}/headroom/packages/core/src\n");
    expect(workflow).toContain("vitest run src/shares-rooms.test.ts\n");
  });

  it("starts for each file of the lab that a pull request changes, and not for a draft", () => {
    for (const path of [".github/workflows/shares.yml", "packages/harness/src/shares.ts", "packages/cells/src/shares.ts", "packages/cells/src/shares-rooms.test.ts", "packages/cells/targets/headroom-rooms/**"]) expect(workflow).toContain(`            ${path}\n`);
    expect(workflow).toContain("if: needs.changes.outputs.match == 'true' && !github.event.pull_request.draft\n");
  });

  it("gives a draft no check with the name of the gate, and no red one", () => {
    const summary = workflow.slice(workflow.indexOf("\n  shares-ok:\n"));
    // a skipped job with the name "Shares OK" is a pass for a merge, thus the job of a draft has another name
    expect(summary).toContain("name: ${{ github.event.pull_request.draft && 'The gate waits for ready' || 'Shares OK' }}\n");
    expect(summary).toContain("if: ${{ !cancelled() && !github.event.pull_request.draft }}\n");
  });
});
