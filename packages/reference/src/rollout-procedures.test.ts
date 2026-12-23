import type { RolloutEvent, RolloutPlan } from "@mark1russell7/service/rollout";
import { ROLLOUT_FORMAT } from "@mark1russell7/service/rollout";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { ProcedureRegistry, invokePath, outputValue } from "@procedures/client";
import { afterAll, describe, expect, it } from "vitest";
import { callTelemetry } from "./call-telemetry.ts";
import { rolloutProcedures } from "./rollout-procedures.ts";

const capture = captureTelemetry();
capture.register();
afterAll(async () => capture.shutdown());

const s = (value: number) => ({ value, unit: "s" });
const PLAN: RolloutPlan = {
  format: ROLLOUT_FORMAT,
  name: "relay",
  from: "1",
  to: "2",
  cells: ["a", "b"],
  deploy: s(10),
  gate: { trials: 5, limit: 0.5, deadline: s(60), baseline: "required", every: s(1), timeout: s(1) },
  undo: "cell",
};
const registry = new ProcedureRegistry();
registry.registerAll(rolloutProcedures());
const call = async (name: string, input: unknown): Promise<unknown> => outputValue(await invokePath(["service", "rollout", name], input, { registry, interceptors: [callTelemetry()] }));

describe("the procedures of a rollout (SYS-168)", () => {
  it("check a plan and give the next step from the events, with one span for each call", async () => {
    expect(await call("check", { plan: PLAN })).toEqual({ ok: true, problems: [] });
    expect(await call("check", { plan: { ...PLAN, gate: { ...PLAN.gate, trials: 10, limit: 0.1 } } })).toMatchObject({ ok: false, problems: [expect.stringMatching(/^gate: 10 trials cannot pass/)] });
    expect(await call("state", { plan: PLAN, events: [] })).toEqual({ versions: { a: "1", b: "1" }, next: { do: "deploy", cell: "a", version: "2" } });
    const arm = { passed: 0, failed: 5, indeterminate: 0, low: 0.6, high: 1 };
    const events: RolloutEvent[] = [
      { ev: "deploy", cell: "a", version: "2", outcome: "ok", error: null },
      { ev: "gate", cell: "a", verdict: { name: "relay/a", outcome: "failed", reason: "over-limit", canary: arm, baseline: { ...arm, passed: 5, failed: 0, low: 0, high: 0.4 }, took: 5000 } },
    ];
    expect(await call("state", { plan: PLAN, events })).toEqual({ versions: { a: "2", b: "1" }, next: { do: "deploy", cell: "a", version: "1" } });
    await expect(call("state", { plan: PLAN, events: events.slice(1) })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await capture.spans()).map((span) => span.name)).toEqual(["check", "check", "state", "state", "state"].map((name) => `service.rollout.${name}`));
  });
});
