import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ChildServer, startChildServer } from "@mark1russell7/rigor-testkit/child";
import { type OtlpCollector, startOtlpCollector } from "@mark1russell7/rigor-testkit/otlp";
import { afterEach, expect, it } from "vitest";
import { CALL_DURATION } from "./call-telemetry.ts";

/**
 * A module that Node loads before the service. The service does not write its port, so this module writes a line with
 * the port of each server that listens. Node tells each listen on a diagnostics channel.
 */
const PORT_REPORT = `import { tracingChannel } from "node:diagnostics_channel";
tracingChannel("net.server.listen").asyncEnd.subscribe(({ server }) => console.log("test port " + server.address().port));`;

/** The scope of the spans of `@procedures/client`, and the scope of the metrics of this package. */
const CLIENT = "@procedures/client";
const REFERENCE = "@systems/reference";

const folders: string[] = [];
let collector: OtlpCollector | undefined;
let server: ChildServer | undefined;

afterEach(async () => {
  await server?.stop();
  await collector?.close();
  server = collector = undefined;
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** This function starts `src/main.ts` as the image does, with the variables of the exporters. */
const start = async (exporters: Readonly<Record<string, string>>): Promise<ChildServer> => {
  const folder = mkdtempSync(join(tmpdir(), "reference-main-"));
  folders.push(folder);
  const tenants = join(folder, "tenants.json");
  writeFileSync(tenants, JSON.stringify({ "token-a": "a" }));
  return startChildServer({
    command: process.execPath,
    args: ["--import", `data:text/javascript,${encodeURIComponent(PORT_REPORT)}`, fileURLToPath(new URL("./main.ts", import.meta.url))],
    env: { PATH: process.env["PATH"], PORT: "0", HOST: "127.0.0.1", TENANTS: tenants, ...exporters },
    report: { from: "stdout", pattern: /^test port (\d+)$/ },
    timeoutMs: 25_000,
    stopGraceMs: 10_000,
  });
};

// reference.test.ts examines the error in the span and in the duration. The collector gives only names.
it("sends the span and the duration of each call to the collector before it ends", async () => {
  const otlp = (collector = await startOtlpCollector());
  const service = (server = await start({ OTEL_EXPORTER_OTLP_ENDPOINT: otlp.endpoint, OTEL_EXPORTER_OTLP_PROTOCOL: "http/json" }));
  const call = (name: string, input: unknown): Promise<Response> =>
    fetch(`http://127.0.0.1:${service.port}/api/doc/${name}`, {
      method: "POST",
      headers: { authorization: "Bearer token-a", "content-type": "application/json" },
      body: JSON.stringify(input),
    });
  expect(await (await call("put", { id: "x", body: { n: 1 } })).json()).toEqual({ version: 1 });
  expect((await call("list", { after: null, limit: 0 })).status).toBe(400);

  // The interval of the metrics is 60 s, thus this export is the flush of the stop.
  expect(await service.stop()).toEqual({ code: 0, signal: null });
  expect(otlp.unread("traces") + otlp.unread("metrics")).toBe(0);
  expect([...(otlp.names("traces").get(CLIENT) ?? [])].sort()).toEqual(["doc.list", "doc.put"]);
  expect(otlp.names("metrics").get(REFERENCE)).toEqual(new Set([CALL_DURATION]));
}, 45_000);
