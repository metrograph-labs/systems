// The load of the overload run of src/http/http-it.test.ts (SYS-185): the start of a server in a process of its own, the law of
// its cost from measured samples, and an open loop of requests at a multiple of its capacity. A closed loop slows down with the
// server, thus it cannot show a knee.

import type { ChildProcess } from "node:child_process";
import { fork } from "node:child_process";
import { Agent, request } from "node:http";
import { fileURLToPath } from "node:url";
import { leastSquares, quantile } from "@mark1russell7/rigor-statistics";
import { seedOf } from "@mark1russell7/rigor-generators";
import { seeded } from "../../src/testing.ts";
import type { OverloadPlan } from "./server.ts";

const SERVER = fileURLToPath(new URL("./server.ts", import.meta.url));

/** The law of the cost of a request, in milliseconds of the event loop: `base + each * units`. */
export interface CostLaw {
  readonly base: number;
  readonly each: number;
  readonly r2: number;
}

/** This function gets the next message of a child that has the field `name`, or it throws when the child stops first. */
const next = <T>(child: ChildProcess, name: string): Promise<T> =>
  new Promise((resolve, reject) => {
    const stopped = (code: number | null): void => reject(new Error(`the server stopped with the code ${code}`));
    child.once("exit", stopped);
    const read = (message: unknown): void => {
      if (typeof message !== "object" || message === null || !(name in message)) return;
      child.off("exit", stopped);
      child.off("message", read);
      resolve((message as Record<string, T>)[name]!);
    };
    child.on("message", read);
  });

/** This function starts a server, gives it to `use`, and stops it. */
const withServer = async <T>(plan: OverloadPlan | null, use: (port: number, child: ChildProcess) => Promise<T>): Promise<T> => {
  const child = fork(SERVER, [JSON.stringify(plan)], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  try {
    return await use(await next<number>(child, "port"), child);
  } finally {
    child.kill("SIGKILL");
  }
};

/** This function measures the law of the cost of the server, with no other work on its event loop. */
export const measureLaw = (): Promise<CostLaw> =>
  withServer(null, async (_port, child) => {
    const samples = next<readonly (readonly [number, number])[]>(child, "samples");
    child.send("samples");
    const rows = await samples;
    const fit = leastSquares(rows.map(([units]) => [units]), rows.map(([, ms]) => ms));
    return { base: Math.max(0, fit.coefficients[0]!), each: fit.coefficients[1]!, r2: fit.r2 };
  });

/** The result of one load. Each time is in milliseconds. */
export interface LoadResult {
  /** This number is the arrivals over the capacity of one event loop. */
  readonly load: number;
  readonly sent: number;
  readonly served: number;
  readonly refused: number;
  /** This count is the requests with an answer that is not 200 and not the record of a refusal. */
  readonly failed: number;
  readonly p99: number;
  readonly refusedP99: number;
  /** This share is the served work over the work that one event loop can do in the time of the run. */
  readonly goodput: number;
}

/** The time of the arrivals of one load, in milliseconds. */
const SPAN = 3000;

/** This function sends an open loop of requests with random sizes and random gaps, at `load` times the capacity by the law. */
export const runLoad = (law: CostLaw, load: number, plan: OverloadPlan | null): Promise<LoadResult> =>
  withServer(plan, async (port) => {
    const random = seeded(seedOf(`overload ${load}`));
    const agent = new Agent({ keepAlive: true, maxSockets: Number.POSITIVE_INFINITY });
    // the mean work is about 10 ms, from 5 ms to 15 ms
    const mean = Math.max(2, Math.round((10 - law.base) / law.each));
    const costOf = (units: number): number => law.base + law.each * units;
    const send = (units: number): Promise<{ readonly status: number; readonly body: string; readonly ms: number; readonly units: number }> =>
      new Promise((resolve, reject) => {
        const from = performance.now();
        const req = request({ host: "127.0.0.1", port, path: `/work/${units}`, agent }, (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (body += chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body, ms: performance.now() - from, units }));
          res.on("error", reject);
        });
        req.on("error", reject);
        req.end();
      });
    const answers: ReturnType<typeof send>[] = [];
    const start = performance.now();
    let at = 0;
    while (at < SPAN) {
      at += (-Math.log(1 - random()) * costOf(mean)) / load;
      const wait = start + at - performance.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      answers.push(send(Math.max(1, Math.round(mean * (0.5 + random())))));
    }
    const all = await Promise.all(answers);
    const elapsed = performance.now() - start;
    agent.destroy();
    const served = all.filter((one) => one.status === 200);
    const refused = all.filter((one) => one.status === 503 && (JSON.parse(one.body) as { end?: string }).end === "refused");
    const p99 = (rows: readonly { readonly ms: number }[]): number => (rows.length === 0 ? 0 : quantile(rows.map((one) => one.ms), 0.99));
    return {
      load,
      sent: all.length,
      served: served.length,
      refused: refused.length,
      failed: all.length - served.length - refused.length,
      p99: p99(served),
      refusedP99: p99(refused),
      goodput: served.reduce((sum, one) => sum + costOf(one.units), 0) / elapsed,
    };
  });
