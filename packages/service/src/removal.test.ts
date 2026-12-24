import { algebraProblems, machineProblems } from "@mark1russell7/automata";
import type { Transition } from "@mark1russell7/automata/replay";
import { replay } from "@mark1russell7/automata/replay";
import { machineSchema } from "@mark1russell7/automata/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Outcome } from "./latch.ts";
import { service } from "./index.ts";
import type { RemovalDecision, RemovalSpec, Signal } from "./removal.ts";
import { REMOVAL_MACHINE, removalGuard } from "./removal.ts";
import { fakeClock, scriptedCheck } from "./testing.ts";

const s = (value: number) => ({ value, unit: "s" }) as const;
const SPEC: RemovalSpec = { name: "api", places: 1, fresh: s(30), silence: "indeterminate" };
const rig = (more: Partial<RemovalSpec> = {}) => {
  const clock = fakeClock();
  const decisions: RemovalDecision[] = [];
  const transitions: Transition[] = [];
  const guard = removalGuard({ ...SPEC, ...more }, { clock, onDecision: (decision) => decisions.push(decision), onTransition: (transition) => transitions.push(transition) });
  const inside = (outcome: Outcome) => guard.report({ view: "inside", from: "api", outcome });
  const outside = (from: string, outcome: Outcome) => guard.report({ view: "outside", from, outcome });
  return { clock, decisions, transitions, guard, inside, outside };
};

describe("the guard against a false removal (S6)", () => {
  it("keeps the service when one check from one place fails, for each place", () => {
    const { inside, outside } = rig();
    inside("ok");
    outside("zone-a", "ok");
    // the inside check alone: the case of a readiness check that reads a shared dependency
    expect(inside("error")).toMatchObject({ action: "keep", reason: "inside-only" });
    inside("ok");
    // one observer alone: its own network fails
    expect(outside("zone-b", "error")).toMatchObject({ action: "keep", outside: "ok" });
    expect(outside("zone-a", "error")).toMatchObject({ action: "keep", reason: "outside-only", failing: ["zone-a", "zone-b"] });
  });

  it("removes the service when the inside and the outside agree, and tells the evidence one time", () => {
    const { inside, outside, decisions } = rig();
    inside("error");
    expect(outside("zone-a", "error")).toMatchObject({ action: "remove", reason: "agree", failing: ["zone-a"], passing: 0 });
    outside("zone-a", "error");
    expect(decisions.map(({ action, reason }) => `${action} ${reason}`)).toEqual(["keep unconfirmed", "remove agree"]);
  });

  it("needs as many outside places as the declaration tells, and more of them than the places that pass", () => {
    const { inside, outside } = rig({ places: 2 });
    inside("error");
    expect(outside("a", "error").action).toBe("keep");
    outside("c", "ok");
    outside("d", "ok");
    expect(outside("b", "error")).toMatchObject({ action: "keep", reason: "inside-only", passing: 2 });
    expect(outside("d", "error")).toMatchObject({ action: "remove", failing: ["a", "b", "d"], passing: 1 });
  });

  it("does not decide on a stale signal, and holds no place that went away", async () => {
    const { clock, guard, inside, outside } = rig();
    outside("a", "error");
    await clock.advance(30_001);
    expect(inside("error")).toMatchObject({ action: "keep", reason: "unconfirmed", outside: "indeterminate", failing: [] });
    expect(guard.decision().failing).toEqual([]);
  });

  it("reads an inside that went silent as the declaration tells", async () => {
    for (const [silence, action] of [["error", "remove"], ["indeterminate", "keep"]] as const) {
      const { clock, inside, outside } = rig({ silence });
      // an inside that sent no report at any time is not silent: it did not start
      expect(outside("a", "error").action).toBe("keep");
      inside("ok");
      await clock.advance(31_000);
      expect(outside("a", "error").action, silence).toBe(action);
    }
  });

  it("brings a removed service back on evidence, not on silence", async () => {
    const { clock, guard, inside, outside } = rig();
    inside("error");
    outside("a", "error");
    await clock.advance(31_000);
    expect(guard.decision()).toMatchObject({ action: "remove", reason: "no-signal" });
    outside("a", "error");
    expect(inside("ok").action).toBe("remove");
    expect(outside("a", "ok")).toMatchObject({ action: "keep", reason: "healthy" });
  });

  it("refuses a declaration that is no guard", () => {
    expect(() => removalGuard({ ...SPEC, places: 0 })).toThrow(/whole number of places/);
    expect(() => removalGuard({ ...SPEC, fresh: s(0) })).toThrow(/above zero for fresh/);
    expect(() => removalGuard(SPEC).check(() => "ok", s(0))).toThrow(/bound above zero/);
  });

  it("holds the rule on random signals, and its transitions replay on its machine", () => {
    const signal = fc.record({ view: fc.constantFrom("inside", "outside"), from: fc.constantFrom("a", "b", "c"), outcome: fc.constantFrom("ok", "error", "indeterminate") });
    expect(machineSchema.safeParse(REMOVAL_MACHINE).success).toBe(true);
    expect([...machineProblems(REMOVAL_MACHINE), ...algebraProblems(REMOVAL_MACHINE)]).toEqual([]);
    fc.assert(
      fc.property(fc.array(signal as fc.Arbitrary<Signal>, { maxLength: 40 }), fc.integer({ min: 1, max: 3 }), (signals, places) => {
        const { guard, transitions } = rig({ places });
        let before = "keep";
        for (const each of signals) {
          const now = guard.report(each);
          // the service leaves only on the agreement of the two views
          if (before === "keep" && now.action === "remove") {
            expect(now).toMatchObject({ inside: "error", outside: "error" });
            expect(now.failing.length).toBeGreaterThanOrEqual(places);
          }
          before = now.action;
        }
        expect(replay(REMOVAL_MACHINE, transitions)).toEqual([]);
      }),
    );
  });
});

/** This function starts a service whose readiness check fails, and tells if the service stays in its endpoints. */
const readyAfterFault = async (guarded: boolean, seen: Outcome): Promise<boolean[]> => {
  const { clock, guard, outside } = rig();
  const script = scriptedCheck("ok");
  const health = await service("api")
    .check(
      { name: "dependency", dependency: null, step: "round-trip", ownConnection: true, gates: "readiness", poll: { interval: s(5), timeout: s(2), jitter: 0 } },
      guarded ? guard.check(script.run, s(1)) : script.run,
    )
    .readiness({ type: "debounce", interval: s(5), failAfter: 2, recoverAfter: 1 })
    .liveness({ type: "window", failAfter: s(60) })
    .startup(s(60))
    .phase("drain", s(15))
    .onRepeatSignal("ignore")
    .cooperativeWindow(s(5))
    .start({ clock, random: () => 0.5 });
  const states = [health.probe("readiness").status === 200];
  for (const behavior of ["error", "hang", "ok"] as const) {
    script.behavior = behavior;
    if (behavior === "ok") script.heal();
    for (let i = 0; i < 5; i += 1) {
      outside("zone-a", behavior === "ok" ? "ok" : seen);
      await clock.advance(5000);
    }
    states.push(health.probe("readiness").status === 200);
  }
  health.stop();
  return states;
};

describe("the guard in front of a readiness check", () => {
  it("keeps the service ready while only the inside check fails or hangs. Without the guard, the service leaves", async () => {
    expect(await readyAfterFault(true, "ok")).toEqual([true, true, true, true]);
    expect(await readyAfterFault(false, "ok")).toEqual([true, false, false, true]);
  });

  it("takes the service out when the callers see the failure too, and brings it back", async () => {
    expect(await readyAfterFault(true, "error")).toEqual([true, false, false, true]);
  });

  it("does not give readiness to a check that did not pass one time", async () => {
    const { guard } = rig();
    const signal = new AbortController().signal;
    let next: () => Outcome = () => "error";
    const check = guard.check(() => next(), s(1));
    expect(await check(signal)).toBe("error");
    next = () => "indeterminate";
    expect(await check(signal)).toBe("indeterminate");
    next = () => {
      throw new Error("no route");
    };
    await expect(check(signal)).rejects.toThrow("no route");
    next = () => "ok";
    expect(await check(signal)).toBe("ok");
    next = () => "error";
    expect(await check(signal)).toBe("ok");
  });
});
