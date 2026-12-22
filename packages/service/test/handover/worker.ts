// The worker of src/handover/handover-it.test.ts: an HTTP service under run() that gets its sockets from
// a port holder. Each answer is the process ID of the worker. The stop message of the holder starts the
// staged shutdown, as SIGTERM does. Node strips the types of the source of the service, thus the worker needs no build.

import { createServer } from "node:http";
import { HANDOVER_STOP, handoverReady, heldListen } from "../../src/handover.ts";
import { httpTransport } from "../../src/http.ts";
import type { Quantity } from "@mark1russell7/quantity";
import { ephemeral, service } from "../../src/index.ts";

const s = (value: number): Quantity => ({ value, unit: "s" });
const ms = (value: number): Quantity => ({ value, unit: "ms" });
const knobs = { server_idle_close: s(5), server_idle_sweep_interval: ms(200), server_retry_after: s(1) };

const web = httpTransport(createServer(), knobs, { listen: heldListen("web"), handover: true });
web.mount((_req, res) => {
  res.end(String(process.pid));
  return true;
});

const svc = service("held")
  .profile(ephemeral)
  .trigger("ipc-message", { match: HANDOVER_STOP, as: "SIGTERM" })
  .server("web", web.knobs, web);
svc.controller("web").route("GET", { idempotent: true });

await svc.run();
handoverReady();
