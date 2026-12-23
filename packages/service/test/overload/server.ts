// The server of the overload run of src/http/http-it.test.ts (SYS-185): a transport on a port of the loopback, in a process of
// its own. Thus the client does not take time from its event loop. The path `/work/<units>` does that count of units of real
// work, and it gives the event loop back after each unit. The argument is the admission in JSON, or `null` for no admission.
// The server answers the message `samples` with the measured time of some counts of units. Node strips the types.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { openAdmission, wholeCost } from "../../src/admission.ts";
import { httpTransport, pathOf } from "../../src/http.ts";
import { detachedLifecycle } from "../../src/testing.ts";

/** The admission of the run: a cost of `base + each * units` in milliseconds of the event loop. */
export interface OverloadPlan {
  readonly base: number;
  readonly each: number;
  readonly size: number;
  readonly queue: { readonly length: number; readonly wait: number };
}

const plan = JSON.parse(process.argv[2] ?? "null") as OverloadPlan | null;
const s = (value: number) => ({ value, unit: "s" });

let sink = 0;
/** This function does one unit of work: a fixed count of steps, thus its time follows the speed of the machine. */
const unit = (): void => {
  let state = sink | 1;
  for (let step = 0; step < 400_000; step += 1) state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + step;
  sink = state;
};
const unitsOf = (url: string | undefined): number | undefined => {
  const found = /^\/work\/(\d+)$/.exec(pathOf(url));
  return found === null ? undefined : Number(found[1]);
};
const work = async (units: number): Promise<void> => {
  for (let done = 0; done < units; done += 1) {
    unit();
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const transport = httpTransport(
  createServer(),
  { server_idle_close: s(30), server_idle_sweep_interval: s(1), server_retry_after: s(1) },
  {
    listen: { port: 0, host: "127.0.0.1" },
    ...(plan === null
      ? {}
      : {
          admission: {
            admission: openAdmission({ name: "overload", size: { "loop.ms": plan.size }, queue: plan.queue }),
            cost: (req) => {
              const units = unitsOf(req.url);
              return units === undefined ? undefined : wholeCost({ "loop.ms": plan.base + plan.each * units });
            },
          },
        }),
  },
);
transport.mount(async (req, res) => {
  const units = unitsOf(req.url);
  if (units === undefined) return false;
  await work(units);
  res.writeHead(200, { "content-type": "text/plain" }).end(String(units));
  return true;
});

process.on("message", async (message) => {
  if (message !== "samples") return;
  const samples: [units: number, ms: number][] = [];
  await work(200);
  for (let round = 0; round < 12; round += 1)
    for (const units of [2, 5, 10, 20, 40]) {
      const from = performance.now();
      await work(units);
      samples.push([units, performance.now() - from]);
    }
  process.send?.({ samples });
});
await transport.start(new AbortController().signal, detachedLifecycle());
process.send?.({ port: (transport.server.address() as AddressInfo).port });
