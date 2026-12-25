// The gate of the actions with netdiag as the add-on (SYS-139 part 4). The readers, the catalog and the policy are the real ones.

import { fakeClock, realClock } from "@mark1russell7/algebra/clock";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { portCases } from "@mark1russell7/service/diagnosis";
import { rootScope } from "@mark1russell7/service/scope";
import { invokePath, outputValue } from "@procedures/client";
import { describe, expect, it } from "vitest";
import { NETDIAG_LIMITS, NETDIAG_OPEN, NETDIAG_OPTIONS, NO_HOST, netdiagPort } from "./cause-netdiag.ts";
import { causeRegistry } from "./cause-procedures.ts";
import type { CauseClass, CauseWorld } from "./causes.ts";
import { CAUSE_CLASSES, CAUSE_TARGET, LIMIT_SEEDS, NO_ADD_ON, causeFindings, causeSweep, limitsOf } from "./causes.ts";

const closed = CAUSE_CLASSES.filter((cause) => !NETDIAG_OPEN.includes(cause));

/** This function gives a world with one fault, no noise and no time. */
const still = (cause: CauseClass): CauseWorld => ({
  clock: fakeClock(),
  noise: 0,
  read: () => Promise.reject(new Error("netdiag has its own probes")),
  sense: (signs, readings) => Promise.resolve(signs[cause] ?? readings[0]),
});

const failure = {
  source: { kind: "call" as const, name: "api" },
  target: CAUSE_TARGET,
  cause: "connect ETIMEDOUT",
  code: "ETIMEDOUT",
  timedOut: false,
  took: { value: 3, unit: "ms" as const },
  sequence: 1,
  scope: rootScope({ name: "test", clock: realClock }),
};

describe("netdiag in the lab of the causes", () => {
  it("holds the rates of each class, on a seed that gave no limit", async () => {
    const rows = await causeSweep({ seed: "gate", port: netdiagPort(), options: NETDIAG_OPTIONS });
    expect(causeFindings(rows, NETDIAG_LIMITS)).toEqual([]);
    // the budget pays for each probe of each visit
    expect(rows.map((row) => row.unpaid)).toEqual(CAUSE_CLASSES.map(() => 0));
  }, 60_000);

  it("has the limits of its five reads, and the classes that it does not repair are the ones with no correct action", async () => {
    const reads = [];
    for (const seed of LIMIT_SEEDS) reads.push(await causeSweep({ seed, port: netdiagPort(), options: NETDIAG_OPTIONS }));
    expect(limitsOf(reads)).toEqual(NETDIAG_LIMITS);
    expect(CAUSE_CLASSES.filter((cause) => NETDIAG_LIMITS[cause].correct === 0)).toEqual(NETDIAG_OPEN);
  }, 120_000);

  it.each(closed)("fails the laws of a cell with the signs of a wrong cause: %s", async (cause) => {
    const as: CauseClass = cause === "copy" ? "name" : "copy";
    const rows = await causeSweep({ seed: "gate", causes: [cause], port: netdiagPort({ cause, as }), options: NETDIAG_OPTIONS });
    expect(causeFindings(rows, NETDIAG_LIMITS).map((finding) => finding.check)).toEqual(["correct", "harm"]);
  }, 30_000);

  it("gives a loop its next pass earlier than no add-on, for a broken path and a broken copy", async () => {
    const causes = ["path", "copy"] as const;
    const helped = await causeSweep({ seed: "gate", causes, port: netdiagPort(), options: NETDIAG_OPTIONS });
    const without = await causeSweep({ seed: "gate", causes, port: NO_ADD_ON });
    for (const [index, cause] of causes.entries()) expect(helped[index]!.back, cause).toBeLessThan(without[index]!.back / 10);
  }, 30_000);

  it.each([
    ["path", "ipv6.broken", { kind: "change-path", prefer: "ipv4" }],
    ["copy", "server.error", { kind: "change-copy" }],
    ["link", "gateway.down", { kind: "wait-network", key: "network" }],
    ["resolver", "resolver.down", { kind: "wait-network", key: "resolver 192.0.2.53:53" }],
    ["name", "name.missing", { kind: "stop" }],
    ["certificate", "tls.cert-invalid", { kind: "stop" }],
    ["blip", "none", { kind: "none" }],
  ] as const)("reads the cause of %s from the raw output of its probes with no noise", async (cause, id, action) => {
    const budget = { signal: new AbortController().signal, spend: () => true };
    const verdict = await netdiagPort()(still(cause)).diagnose(failure, budget as never);
    expect(verdict).toMatchObject({ cause: id, action });
  });

  it.each(portCases(() => netdiagPort()({ ...still("blip"), clock: realClock }), [failure]).map((one) => [one.name, one] as const))("passes the case of a port: %s", async (_, one) => one.run());

  it("has a host that starts no program, thus a probe that asks for one fails", async () => {
    await expect(NO_HOST.run("ping", ["192.0.2.10"], {} as never)).rejects.toThrow("no programs");
  });

  it("is a port of the procedures, with its own limits and its name in the telemetry", async () => {
    const capture = captureTelemetry();
    try {
      const registry = causeRegistry({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test") });
      const call = async (name: string, input: unknown) => (await outputValue(await invokePath(["lab", "causes", name], input, { registry }))) as { readonly rows: readonly unknown[]; readonly findings: readonly unknown[] };
      const read = await call("sweep", { runs: 50, causes: ["blip"], port: "netdiag" });
      expect(read.findings).toEqual([]);
      // the same rows break the limits of the reference add-on, which repairs a blip
      expect((await call("check", { rows: read.rows })).findings).toMatchObject([{ check: "correct", cause: "blip" }]);
      expect((await call("check", { rows: read.rows, port: "netdiag" })).findings).toEqual([]);
      const wrong = await call("sweep", { runs: 50, causes: ["copy"], port: "netdiag", misread: { cause: "copy", as: "name" } });
      expect(wrong.findings).toMatchObject([{ check: "correct", cause: "copy" }, { check: "harm", cause: "copy" }]);
      expect((await capture.spans()).filter((span) => span.name.startsWith("lab.causes")).map((span) => span.attributes["lab.causes.port"])).toEqual(["netdiag", "reference", "netdiag", "netdiag"]);
      expect((await capture.metricPoints()).some((point) => point.name === "lab.causes.runs" && point.attributes["lab.causes.port"] === "netdiag")).toBe(true);
    } finally {
      await capture.shutdown();
    }
  }, 30_000);
});
