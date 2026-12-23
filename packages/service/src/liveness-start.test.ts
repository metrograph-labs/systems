import { createServer, type RequestListener } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { endFileOf, LIVENESS_RULES, type LivenessWorkerData, pingLiveness, readLastEnd, startLiveness, startProbe, writeLastEnd } from "./liveness.ts";
import { loopMetrics, tracedRound } from "./otel.ts";
import { fakeClock } from "./testing.ts";

const dir = mkdtempSync(join(tmpdir(), "liveness-start-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const closes: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0)) await close();
});

/** This function starts a server on the loopback and gives its liveness address. */
const serve = async (listener: RequestListener): Promise<string> => {
  const server = createServer(listener);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  closes.push(() => {
    server.closeAllConnections();
    return new Promise((done) => server.close(() => done()));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/_probes/liveness`;
};

describe("startLiveness on the main thread", () => {
  it("writes the start lines, then a heartbeat line in each interval, with the metrics and the span of its loops", async () => {
    const capture = captureTelemetry();
    const unregister = capture.register();
    closes.push(async () => {
      unregister();
      await capture.shutdown();
    });
    const clock = fakeClock(0);
    const lines: string[] = [];
    const logFile = join(dir, "main.log");
    writeLastEnd(endFileOf(logFile), { pid: 7, at: "2026-11-27T02:16:47.000Z", reason: "hang", lastAnswer: null, freeBytes: 0 });
    const liveness = startLiveness({
      url: "http://127.0.0.1:1/_probes/liveness",
      logFile,
      log: (line) => lines.push(line),
      running: () => true,
      inFlight: () => 3,
      more: () => "Cache: 9 hits.",
      heartbeatMs: 1000,
      stateMs: 500,
      clock,
      owner: "shop",
      metrics: loopMetrics(),
      traced: (round) => tracedRound("shop.heartbeat", round),
    });
    closes.push(() => liveness.stop());
    expect(lines[0]).toMatch(/^liveness: the shop \(process \d+\) started at .* The last end by the liveness check: process 7 at 2026-11-27T02:16:47.000Z, the reason hang/);
    expect(lines[1]).toContain("After 2 failed probes in sequence the shop ends, and its service manager starts it again. Before the first answer, a miss counts only after 300 s. The most time to find a hang is 70 s.");
    await clock.advance(1000);
    expect(lines[2]).toMatch(/^heartbeat: up \d+ s, rss \d+ MB, heap \d+ MB, 3 requests in flight, the line came 0 ms late\. Cache: 9 hits\.$/);
    expect((await capture.spans()).map((span) => span.name)).toEqual(["shop.heartbeat round"]);
    const { resourceMetrics } = await capture.metricReader.collect();
    const rounds = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics).find((metric) => metric.descriptor.name === "loop.rounds");
    expect(rounds?.dataPoints.map((point) => [point.attributes["loop.name"], point.value])).toEqual([
      ["shop liveness state", 2],
      ["shop heartbeat line", 1],
    ]);
  });

  it("needs no log file and no telemetry, and tells when its worker stops with an error", async () => {
    const clock = fakeClock(0);
    const lines: string[] = [];
    const liveness = startLiveness({ url: "http://127.0.0.1:1/_probes/liveness", logFile: null, log: (line) => lines.push(line), running: () => false, clock });
    closes.push(() => liveness.stop());
    expect(lines[0]).toMatch(/^liveness: the service \(process \d+\) started at .* No end by the liveness check is on record\.$/);
    await clock.advance(60_000);
    expect(lines[2]).toMatch(/0 requests in flight, the line came 0 ms late\.$/);
    liveness.worker.emit("error", new Error("out of memory"));
    expect(lines.at(-1)).toBe("liveness: the worker of the probe stopped: out of memory");
  });
});

describe("pingLiveness", () => {
  it("gives true only for the answer 200", async () => {
    const never = new AbortController().signal;
    expect(await pingLiveness(await serve((_request, response) => void response.end("ok")), never)).toBe(true);
    expect(await pingLiveness(await serve((_request, response) => void response.writeHead(503).end()), never)).toBe(false);
    expect(await pingLiveness(await serve((_request, response) => void response.writeHead(302, { location: "/" }).end()), never)).toBe(false);
    expect(await pingLiveness("http://127.0.0.1:1/_probes/liveness", never)).toBe(false);
  });

  it("gives false at its time limit", async () => {
    expect(await pingLiveness(await serve(() => undefined), AbortSignal.timeout(50))).toBe(false);
  });
});

describe("the worker of the probe", () => {
  it("writes its lines and the record of the end straight to the files, and then ends the process", async () => {
    const logFile = join(dir, "worker.log");
    const state = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    new Int32Array(state)[0] = 1;
    const workerData: LivenessWorkerData = { url: "http://127.0.0.1:1/_probes/liveness", logFile, state, rules: { intervalMs: 20, timeoutMs: 1000, misses: 2 }, owner: "shop" };
    vi.doMock("node:worker_threads", async (original) => ({ ...(await original<object>()), workerData }));
    const killed = new Promise<unknown[]>((done) => void vi.spyOn(process, "kill").mockImplementation((...args) => (done(args), true)));
    closes.push(async () => {
      vi.restoreAllMocks();
      vi.doUnmock("node:worker_threads");
    });
    await import("./liveness/worker.ts");
    expect(await killed).toEqual([process.pid, "SIGKILL"]);
    const text = readFileSync(logFile, "utf8");
    expect(text).toMatch(/^\S+Z liveness: probe 1 of 2 of \S+ failed, no answer since the start of the probe at /);
    expect(text).toContain(`The shop (process ${process.pid}) ends now, and its service manager starts it again.`);
    expect(readLastEnd(endFileOf(logFile))).toMatchObject({ pid: process.pid, reason: "start-stall", lastAnswer: null });
  });

  it("ends the process also when the record of the end fails", async () => {
    const clock = fakeClock(0);
    let ends = 0;
    startProbe({
      url: "http://127.0.0.1:1/_probes/liveness",
      running: () => true,
      log: () => undefined,
      end: () => void (ends += 1),
      ping: async () => false,
      rules: { ...LIVENESS_RULES, startGraceMs: 0 },
      now: () => new Date(clock.now()),
      clock,
      record: () => {
        throw new Error("the disk is full");
      },
    });
    for (let round = 0; round < 3; round += 1) {
      await clock.advance(30_000);
      await new Promise((done) => setImmediate(done));
    }
    expect(ends).toBe(1);
  });
});
