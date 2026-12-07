import { fork } from "node:child_process";
import { Agent, get } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { portHolder, type HolderEvent } from "../handover.ts";

/**
 * The handover of ports on real processes, opt-in with PROCESS_IT=1. A holder forks HTTP workers under
 * run(), and two swaps come during a keep-alive load. The test passes when no request fails and three
 * workers answered. Before the handover, each restart refused connections for some seconds. Only CI starts
 * these tests (.github/workflows/process.yml), on Linux and on Windows. The unit tests (handover.test.ts) use fake workers.
 */

const RUN = process.env["PROCESS_IT"] === "1";
const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, "..", "..", "test", "handover", "worker.mjs");
const HOST = "127.0.0.1";
const CLIENTS = 8;
const sleep = (time: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, time));

/** This function sends one request, and it gives the process ID in the answer. */
const ask = (port: number, agent: Agent): Promise<string> =>
  new Promise((resolve, reject) => {
    const req = get({ host: HOST, port, path: "/", agent }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => (res.statusCode === 200 ? resolve(text) : reject(new Error(`status ${res.statusCode}`))));
      res.on("error", reject);
    });
    req.on("error", reject);
  });

describe.skipIf(!RUN)("the handover of ports on real processes", () => {
  it("swaps the worker two times during a keep-alive load, and no request fails", async () => {
    const events: HolderEvent[] = [];
    const holder = portHolder({
      listeners: { web: { host: HOST, port: 0 } },
      spawn: () => fork(WORKER, [], { stdio: ["ignore", "inherit", "inherit", "ipc"] }),
      readyWithin: 30_000,
      stopWithin: 15_000,
      onEvent: (event) => events.push(event),
    });
    await holder.start();
    const agent = new Agent({ keepAlive: true, maxSockets: CLIENTS });
    const answers = new Map<string, number>();
    const failures: string[] = [];
    let stop = false;
    const client = async (): Promise<void> => {
      while (!stop) {
        try {
          const pid = await ask(holder.addresses()["web"]!.port, agent);
          answers.set(pid, (answers.get(pid) ?? 0) + 1);
        } catch (error) {
          failures.push(String((error as NodeJS.ErrnoException).code ?? (error as Error).message));
        }
      }
    };
    try {
      const clients = Array.from({ length: CLIENTS }, client);
      // the first requests wait in the queue of the holder until the first worker is ready
      await sleep(500);
      expect(await holder.swap("first swap")).toMatchObject({ swapped: true });
      await sleep(500);
      expect(await holder.swap("second swap")).toMatchObject({ swapped: true });
      await sleep(500);
      stop = true;
      await Promise.all(clients);
      expect(failures).toEqual([]);
      expect(answers.size).toBe(3);
      for (const count of answers.values()) expect(count).toBeGreaterThan(0);
      const exits = events.flatMap((event) => (event.type === "exit" ? [{ expected: event.expected, code: event.code, signal: event.signal }] : []));
      // the stop message is SIGTERM for the runner: a clean stop at SIGTERM exits with 128 + 15
      expect(exits).toEqual([
        { expected: true, code: 143, signal: null },
        { expected: true, code: 143, signal: null },
      ]);
    } finally {
      stop = true;
      agent.destroy();
      await holder.stop();
    }
  }, 120_000);
});
