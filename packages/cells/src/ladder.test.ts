import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { templated } from "@mark1russell7/harness";
import { schedule } from "@mark1russell7/rigor-chaos";
import { type ChildServer, startChildServer } from "@mark1russell7/rigor-testkit/child";
import { RUNS } from "./catalog.ts";
import {
  LADDER_CELLS,
  REFERENCE_BUILD,
  REFERENCE_FILES,
  RUNGS,
  VOID_MARGIN,
  activeOf,
  decidingCount,
  durationOf,
  ladderStreams,
  plannedOf,
  procedureRequest,
  referenceHop,
  tenantName,
  tenantRequests,
  tokenOf,
} from "./ladder.ts";

describe("the rungs of the ladder", () => {
  it("gives the Wilson count of each rung of SYS-93", () => {
    expect(RUNGS.map((rung) => decidingCount(1 - rung.availability))).toEqual([381, 765, 3_838, 3_838]);
  });

  it("makes ten percent of the tenants active, and at least one", () => {
    expect(RUNGS.map(activeOf)).toEqual([1, 1, 10, 100]);
  });

  it("gives each rung enough planned arrivals to decide with 2 void runs, and runs of 5 s at least", () => {
    for (const rung of RUNGS) {
      // the arrivals of one run, from the schedules that the client of the harness follows
      const each = ladderStreams(rung).reduce((sum, stream) => sum + schedule(stream.plan.profile, stream.plan.options).times.length, 0);
      expect(each).toBe(plannedOf(rung, durationOf(rung)));
      expect((RUNS - VOID_MARGIN) * each).toBeGreaterThanOrEqual(decidingCount(1 - rung.availability));
      expect(durationOf(rung)).toBeGreaterThanOrEqual(5_000);
      // a run 1 s shorter does not hold the count, unless the run is at its shortest
      if (durationOf(rung) > 5_000) expect((RUNS - VOID_MARGIN) * plannedOf(rung, durationOf(rung) - 1_000)).toBeLessThan(decidingCount(1 - rung.availability));
    }
    expect(VOID_MARGIN).toBe(2);
    // the first records of the ladder planned 58, 483 and 5,051 arrivals at 5 s (SYS-93)
    expect([RUNGS[0]!, RUNGS[2]!, RUNGS[3]!].map((each) => plannedOf(each, 5_000))).toEqual([58, 483, 5_051]);
  });

  it("gives one stream for each active tenant, each with its own seed, at 10 requests each second", () => {
    const streams = ladderStreams(RUNGS[2]!);
    expect(streams.map((stream) => stream.key)).toEqual(Array.from({ length: 10 }, (_, index) => tenantName(index)));
    expect(new Set(streams.map((stream) => JSON.stringify(stream.plan.options))).size).toBe(10);
    expect(streams[0]!.plan).toMatchObject({ profile: [{ ms: 5_000, from: 10, to: 10 }], options: { arrivals: "poisson" } });
  });

  it("has a cell for each rung, with the limit of its availability on the failed arrivals", () => {
    expect(LADDER_CELLS.map((cell) => cell.name.split(",")[0])).toEqual(["LADDER.1", "LADDER.10", "LADDER.100", "LADDER.1000"]);
    expect(LADDER_CELLS.map((cell) => (cell.prediction.detects === null ? cell.prediction.load?.failures : undefined))).toEqual([0.01, 0.005, 0.001, 0.001]);
    for (const cell of LADDER_CELLS) expect(cell).toMatchObject({ client: "load", probe: { mode: "schedule" }, fault: "none", targetSetup: [expect.any(Array)] });
  });
});

describe("the hop of the reference service", () => {
  it("builds from the reference package, with a lockfile beside the manifest", () => {
    expect(REFERENCE_BUILD).toMatchObject({ kind: "build", dockerfile: "image/Dockerfile" });
    expect(REFERENCE_BUILD.files).toEqual(expect.arrayContaining(["image/package.json", "image/npm-lock.json", "src/main.ts"]));
  });

  // the image copies named files: the cells of SYS-93 needed service.ts, which the first list did not have
  it("copies each source that main.ts imports, and the Dockerfile copies the same sources", () => {
    const sources = new Set<string>();
    const visit = (file: string) => {
      if (sources.has(file)) return;
      sources.add(file);
      const text = readFileSync(fileURLToPath(new URL(`../../reference/${file}`, import.meta.url)), "utf8");
      for (const match of text.matchAll(/from "\.\/([\w-]+\.ts)"/g)) visit(`src/${match[1]}`);
    };
    visit("src/main.ts");
    expect(REFERENCE_FILES.filter((file) => file.startsWith("src/")).sort()).toEqual([...sources].sort());
    const dockerfile = readFileSync(fileURLToPath(new URL("../../reference/image/Dockerfile", import.meta.url)), "utf8");
    const copied = /^COPY (src\/.+) \.\/src\/$/m.exec(dockerfile)?.[1]?.split(" ") ?? [];
    expect(copied.sort()).toEqual([...sources].sort());
  });

  it("writes the address of the replica set and each tenant of the rung into its files", () => {
    const hop = referenceHop(RUNGS[1]!);
    expect(templated(hop.files!["/srv/mongo.env"]!, "10.0.3.2:27017")).toBe("MONGO_HOST=10.0.3.2\nMONGO_PORT=27017\n");
    const tenants = JSON.parse(hop.files!["/srv/tenants.json"]!) as Record<string, string>;
    expect(Object.keys(tenants)).toHaveLength(10);
    expect(tenants[tokenOf("t0001")]).toBe("t0001");
  });

  it.skipIf(process.platform === "win32")("gives the stop of the container to the service, and waits for its end", async () => {
    const folder = mkdtempSync(join(tmpdir(), "reference-hop-"));
    const [up, down] = [join(folder, "up"), join(folder, "down")];
    writeFileSync(join(folder, "mongo.env"), "");
    writeFileSync(
      join(folder, "main.cjs"),
      `const { writeFileSync } = require("node:fs");
       process.on("SIGTERM", () => setTimeout(() => { writeFileSync(${JSON.stringify(down)}, ""); process.exit(0); }, 100));
       setInterval(() => {}, 1000);
       writeFileSync(${JSON.stringify(up)}, String(process.pid));`,
    );
    const [program, ...args] = referenceHop(RUNGS[0]!).command!;
    const local = args.map((arg) => arg.replace("/srv/mongo.env", join(folder, "mongo.env")).replace("node /srv/src/main.ts", `"${process.execPath}" "${join(folder, "main.cjs")}"`));
    const shell = spawn(program!, local, { stdio: "ignore", detached: true });
    try {
      const ended = once(shell, "exit");
      await expect.poll(() => existsSync(up) && readFileSync(up, "utf8"), { timeout: 10_000, interval: 10 }).toMatch(/^\d+$/);
      // the first process of the container is the shell, thus a STOP gets to the service
      expect(Number(readFileSync(up, "utf8"))).not.toBe(shell.pid);
      shell.kill("SIGTERM");
      await ended;
      expect(existsSync(down)).toBe(true);
    } finally {
      // the group holds the service too, also when the shell ended before it
      try {
        process.kill(-shell.pid!, "SIGKILL");
      } catch {
        // each process of the group ended
      }
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("frames each request with the length of its body in bytes", () => {
    const request = procedureRequest("doc/put", "token-t0001", { id: "d0", body: { name: "é" } });
    const [head, body] = request.split("\r\n\r\n");
    expect(head).toContain(`Content-Length: ${Buffer.byteLength(body!)}`);
    expect(Buffer.byteLength(body!)).toBe(body!.length + 1);
  });
});

/**
 * A module that Node loads before the reference service. The service does not write its port, so this module writes a line
 * with the port of each server that listens. Node tells each listen on a diagnostics channel.
 */
const PORT_REPORT = `import { tracingChannel } from "node:diagnostics_channel";
tracingChannel("net.server.listen").asyncEnd.subscribe(({ server }) => console.log("test port " + server.address().port));`;

/** This function reads the responses of one socket: the status and the body of each, in order, after it writes the requests. */
const exchange = (port: number, requests: readonly string[]): Promise<Array<{ status: number; body: unknown }>> =>
  new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let bytes = Buffer.alloc(0);
    const responses: Array<{ status: number; body: unknown }> = [];
    socket.on("error", reject);
    socket.on("data", (chunk: Buffer) => {
      bytes = Buffer.concat([bytes, chunk]);
      for (;;) {
        const end = bytes.indexOf("\r\n\r\n");
        if (end < 0) break;
        const head = bytes.subarray(0, end).toString("latin1");
        const length = Number(/content-length:\s*(\d+)/i.exec(head)?.[1] ?? Number.NaN);
        if (!Number.isFinite(length)) return reject(new Error(`a response with no Content-Length: ${head}`));
        if (bytes.length < end + 4 + length) break;
        responses.push({ status: Number(head.split(" ")[1]), body: JSON.parse(bytes.subarray(end + 4, end + 4 + length).toString("utf8")) });
        bytes = bytes.subarray(end + 4 + length);
      }
      if (responses.length === requests.length) {
        socket.end();
        resolve(responses);
      }
    });
    // the driver can send the next request before the reply of the last one, thus the test sends both at once
    socket.write(requests.join(""));
  });

describe("the requests of a tenant against the reference service", () => {
  const folder = mkdtempSync(join(tmpdir(), "ladder-"));
  let server: ChildServer | undefined;
  let port = 0;

  beforeAll(async () => {
    const tenants = join(folder, "tenants.json");
    writeFileSync(tenants, JSON.stringify({ [tokenOf("t0001")]: "t0001" }));
    // the image starts the same file in the same way: Node strips the types, and no build step occurs
    const main = fileURLToPath(new URL("../../reference/src/main.ts", import.meta.url));
    // the service listens on port 0. The line with its port comes after the listener accepts
    server = await startChildServer({
      command: process.execPath,
      args: ["--import", `data:text/javascript,${encodeURIComponent(PORT_REPORT)}`, main],
      env: { ...process.env, PORT: "0", HOST: "127.0.0.1", TENANTS: tenants },
      report: { from: "stdout", pattern: /^test port (\d+)$/ },
      ready: new RegExp(referenceHop(RUNGS[0]!).ready!),
      timeoutMs: 25_000,
    });
    port = server.port;
  }, 30_000);

  afterAll(async () => {
    await server?.stop();
    rmSync(folder, { recursive: true, force: true });
  });

  // the listener refuses a Host that is not a loopback name on a loopback socket (DNS rebinding), thus this test names 127.0.0.1
  it("answers the put and the get of a tenant on one connection, in order", async () => {
    expect(await exchange(port, tenantRequests("t0001", "127.0.0.1"))).toEqual([
      { status: 200, body: { version: 1 } },
      { status: 200, body: { doc: { id: "d0", body: { tenant: "t0001" }, version: 1 } } },
    ]);
  });

  it("refuses an unknown token with a status that the harness counts as a failure", async () => {
    const [refused] = await exchange(port, [tenantRequests("t9999", "127.0.0.1")[1]!]);
    expect(refused).toMatchObject({ status: 401, body: { code: "UNAUTHORIZED" } });
  });
});
