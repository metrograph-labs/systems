// @mark1russell7/service/testing: the seams of the runtime for tests. A fake clock gives exact,
// repeatable timing. A seeded random gives the same jitter on each run. A fake process takes
// signals and keeps the exit codes. A quiet server answers until it goes quiet, and then it holds
// its connections open without an answer. A test logger keeps each log entry. `contractCases` generates the contract test of a
// declaration, and `transportConformance` generates the conformance test of a transport. A fake host
// gives the ports of the host entry, thus a test installs no task and starts no process.

import type { AddressInfo, Server, Socket } from "node:net";
import { createServer } from "node:net";

export type { Behavior, FakeClock, FakeProcess, FakeProcessOptions, ScriptedCheck, TestLogger } from "./fakes.ts";
export { fakeClock, fakeProcess, scriptedCheck, seeded, testLogger } from "./fakes.ts";
export type { ContractCase, ContractOptions } from "./contract.ts";
export { contractCases } from "./contract.ts";
export type {
  CallerView,
  ConformanceOptions,
  ConformanceRecord,
  HeldWork,
  SeenEnd,
  StreamCall,
  SubjectFactory,
  TransportSubject,
} from "./conformance.ts";
export { detachedLifecycle, transportConformance } from "./conformance.ts";
export type { FakeChild, FakeHost, FakeHostOptions, RecordedCommand, RecordedSignal } from "./host/fakes.ts";
export { fakeHost } from "./host/fakes.ts";

/** A quiet server is a TCP echo server that can stop its answers and keep its connections open. */
export interface QuietServer {
  readonly port: number;
  /** This method stops the answers. The connections stay open, and the server reads and discards the data. */
  quiet(): void;
  /** This method starts the answers again. */
  speak(): void;
  /** This count is the number of open connections. */
  readonly connections: number;
  /** This method closes each connection and the server. At the end of the promise, `connections` is 0. */
  close(): Promise<void>;
}

/**
 * This function starts a quiet server on the loopback address. A check against it passes while it
 * answers. When it goes quiet, the check sees a connection that is open but silent. A frozen peer
 * and a black hole that keeps the connection look the same.
 */
export const quietServer = async (): Promise<QuietServer> => {
  let silent = false;
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));
    socket.on("data", (chunk) => {
      if (!silent) socket.write(chunk);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return {
    port: (server.address() as AddressInfo).port,
    quiet: () => {
      silent = true;
    },
    speak: () => {
      silent = false;
    },
    get connections() {
      return sockets.size;
    },
    close: async () => {
      // A destroyed socket leaves the set at its close event, after the close of the server.
      // Thus the promise also waits for the close event of each socket.
      const closed = [...sockets].map((socket) => new Promise<void>((resolve) => socket.once("close", () => resolve())));
      for (const socket of sockets) socket.destroy();
      await Promise.all([...closed, new Promise<void>((resolve) => server.close(() => resolve()))]);
    },
  };
};
