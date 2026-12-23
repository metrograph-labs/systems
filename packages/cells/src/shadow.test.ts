import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode } from "@opentelemetry/api";
import { ProcedureRegistry, invokePath, outputValue } from "@procedures/client";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { ARM_LEASES, withoutKeepAlivePeriod } from "../targets/etcd-shadow/parts.ts";
import { LAST_END, LEASES, leasesOf, shadowAgreement, shadowProcedures } from "./shadow.ts";

const TARGET = fileURLToPath(new URL("../targets/etcd-shadow/", import.meta.url));

/** This function gives the lines of an arm: each end is the TTL, plus a place in the expiry loop, plus `more`. */
const arm = (more = 0, ttl = 2): string =>
  [
    { ev: "ready" },
    ...Array.from({ length: LEASES }, (_, i) => ({ ev: "lease", i, ttl, request: 2 + more / 1_000, end: ttl * 1_000 + ((i * 211) % 500) + more })),
    { ev: "done", count: LEASES },
  ]
    .map((line) => `${JSON.stringify(line)}\n`)
    .join("");
const held = (arms: Parameters<typeof shadowAgreement>[0]) => Object.fromEntries(shadowAgreement(arms).claims.map(({ claim, holds }) => [claim, holds]));

describe("the agreement test of Shadow (SYS-89)", () => {
  it("holds each claim for two arms with the same timers", () => {
    expect(held({ linux: arm(3), shadow: arm(), again: arm() })).toEqual({ law: true, timers: true, replay: true });
    expect(LAST_END).toBe(2_830);
  });

  it("fails the one claim that an arm breaks", () => {
    // the ends stay in the band, and they are 280 ms late
    expect(held({ linux: arm(), shadow: arm(280), again: arm(280) })).toEqual({ law: true, timers: false, replay: true });
    expect(held({ linux: arm(), shadow: arm(), again: arm(0.001) })).toEqual({ law: true, timers: true, replay: false });
    // a server with no floor of the TTL
    expect(held({ linux: arm(), shadow: arm(0, 1), again: arm(0, 1) })).toEqual({ law: false, timers: false, replay: true });
    // a clock that is late on both arms: the arms agree, and the law does not hold
    expect(held({ linux: arm(400), shadow: arm(400), again: arm(400) })).toEqual({ law: false, timers: true, replay: true });
  });

  it("refuses an arm that stopped before its end", () => {
    const short = arm().split("\n").slice(0, 10).join("\n");
    expect(() => shadowAgreement({ linux: arm(), shadow: arm(), again: short })).toThrow("the arm has 9 leases, wanted 60 and the line done");
  });

  it("gives the claims as a procedure, with a span and a count of each claim", async () => {
    const capture = captureTelemetry();
    try {
      const registry = new ProcedureRegistry();
      registry.registerAll(shadowProcedures({ meter: capture.meterProvider.getMeter("test"), tracer: capture.tracerProvider.getTracer("test") }));
      const call = async (input: unknown) => outputValue(await invokePath(["lab", "shadow", "agree"], input, { registry }));
      expect(await call({ linux: arm(), shadow: arm(), again: arm() })).toMatchObject({ claims: [{ holds: true }, { holds: true }, { holds: true }] });
      await call({ linux: arm(), shadow: arm(280), again: arm(280) });
      await expect(call({ linux: "", shadow: "", again: "" })).rejects.toThrow("the arm has 0 leases");
      expect((await capture.spans()).map((span) => span.status.code)).toEqual([SpanStatusCode.UNSET, SpanStatusCode.ERROR, SpanStatusCode.ERROR]);
      expect((await capture.metricPoints()).map((point) => Object.values(point.attributes).join(" ")).sort()).toEqual(["law true", "replay true", "timers false", "timers true"]);
    } finally {
      await capture.shutdown();
    }
  });
});

describe("the client of the agreement test", () => {
  it("reads the end of each lease from the JSON gateway of etcd", async () => {
    // a gateway that keeps each key for 60 ms, with the strings that the gateway of etcd uses for its numbers
    const keys = new Map<string, number>();
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (part: Buffer) => (body += part.toString()));
      request.on("end", () => {
        const input = (body === "" ? {} : JSON.parse(body)) as { readonly key: string; readonly lease?: string };
        const answer = (): unknown => {
          if (request.url === "/health") return { health: "true" };
          if (request.url === "/v3/lease/grant") return { ID: "7587", TTL: "2" };
          if (request.url === "/v3/kv/put") return input.lease === "7587" ? (keys.set(input.key, performance.now() + 60), {}) : null;
          return (keys.get(input.key) ?? 0) > performance.now() ? { count: "1" } : {};
        };
        response.end(JSON.stringify(answer()));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const { stdout } = await promisify(execFile)("python3", [join(TARGET, "leases.py"), url, "3"]);
      const leases = leasesOf(stdout, 3);
      expect(leases.map((lease) => lease.ttl)).toEqual([2, 2, 2]);
      for (const lease of leases) expect(lease.end).toBeGreaterThanOrEqual(60);
    } finally {
      server.close();
    }
  });

  it("asks for the count of leases that the comparison wants, in each arm", () => {
    expect(readFileSync(join(TARGET, "shadow.yaml"), "utf8")).toContain(`http://server:2379 ${LEASES}\n`);
    expect(ARM_LEASES).toBe(LEASES);
  });

  it("removes the keep-alive period from the listener of etcd, and refuses a source with no such call", () => {
    const call = '\tif err := kac.SetKeepAlivePeriod(30 * time.Second); err != nil {\n\t\treturn nil, fmt.Errorf("SetKeepAlivePeriod failed, %w", err)\n\t}\n';
    expect(withoutKeepAlivePeriod(`import (\n\t"net"\n\t"time"\n)\n${call}\treturn kac, nil\n`)).toBe('import (\n\t"net"\n)\n\treturn kac, nil\n');
    expect(() => withoutKeepAlivePeriod("\treturn kac, nil\n")).toThrow("does not have the call");
  });
});

describe("the workflow Shadow", () => {
  const workflow = readFileSync(new URL("../../../.github/workflows/shadow.yml", import.meta.url), "utf8");

  it("builds the programs, operates the arms, and gives their folder to this test", () => {
    const steps = ["targets/etcd-shadow/arms.ts build", 'targets/etcd-shadow/arms.ts run "$RUNNER_TEMP/shadow"', "SHADOW_RECORDS: ${{ runner.temp }}/shadow", "vitest run --silent=false src/shadow.test.ts"];
    const places = steps.map((step) => workflow.indexOf(step));
    expect(places.every((place) => place > 0), String(places)).toBe(true);
    expect([...places].sort((a, b) => a - b)).toEqual(places);
  });

  it("starts for each file of the test that a pull request changes, and not for a draft", () => {
    for (const path of [".github/workflows/shadow.yml", "packages/cells/src/shadow.ts", "packages/cells/src/shadow.test.ts", "packages/cells/src/etcd-lease.ts", "packages/cells/targets/etcd-shadow/**"]) expect(workflow).toContain(`            ${path}\n`);
    expect(workflow).toContain("if: needs.changes.outputs.match == 'true' && !github.event.pull_request.draft\n");
    // the default types do not have the end of the draft, thus the work would never start
    expect(workflow).toContain("types: [opened, synchronize, reopened, ready_for_review]");
  });

  it("gives a draft no check with the name of the gate, and no red one", () => {
    const summary = workflow.slice(workflow.indexOf("\n  shadow-ok:\n"));
    // a skipped job with the name "Shadow OK" is a pass for a merge, thus the job of a draft has another name
    expect(summary).toContain("name: ${{ github.event.pull_request.draft && 'The gate waits for ready' || 'Shadow OK' }}\n");
    expect(summary).toContain("if: ${{ !cancelled() && !github.event.pull_request.draft }}\n");
  });
});

// The workflow gives the folder of the records of arms.ts. The first run in CI decides the claims.
const RECORDS = process.env["SHADOW_RECORDS"];
describe.skipIf(RECORDS === undefined)("the records of a run in CI", () => {
  it("holds the law, the timers and the replay", () => {
    const read = (name: string) => {
      const path = join(RECORDS!, `${name}.jsonl`);
      return existsSync(path) ? readFileSync(path, "utf8") : "";
    };
    const { claims } = shadowAgreement({ linux: read("linux"), shadow: read("shadow-a"), again: read("shadow-b") });
    expect(claims.filter((claim) => !claim.holds)).toEqual([]);
  });
});
