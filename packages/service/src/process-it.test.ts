import type { ChildProcess } from "node:child_process";
import { fork, spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "tsdown";
import { beforeAll, describe, expect, it } from "vitest";
import { compare, ruleDifferences, tableOf } from "../test/contract/compare.ts";
import type { ServiceContract } from "../test/contract/contract.ts";
import { BREAKS, type Break, differencesOf, exportDifferences, failedStartDifferences, type Fault, live, type Subject, telemetryDifferences, vectorDifferences } from "../test/contract/process-suite.ts";

/**
 * SYS-21, A14, SYS-126 and SYS-134: child processes on the process of Node, opt-in with PROCESS_IT=1.
 * - The parent sends the IPC message "shutdown", and the child stops through its staged shutdown,
 *   as at SIGTERM.
 * - A child whose only part is a worker on the real clock stays alive through the hold of its
 *   lifecycle. The timers of the worker do not keep it alive.
 * - A child whose only work is a wait that it awaits (retry, a retrier, within) ends each wait.
 *   The default clock of each wait keeps the process alive.
 * - A child whose only work is the wait for the deadline of a scope gets the abort at the deadline.
 *   The timer of the deadline keeps the process alive.
 * - The reference service of the contract in Node.js and the pilot in Rust pass the same suite, and each
 *   broken copy of them fails it. The two then run at three loads, and the table goes to the summary of the job.
 * These tests start real processes, thus only CI starts them (.github/workflows/process.yml), on
 * Linux and on Windows. The same parts on the fake process run in the unit tests (runner.test.ts).
 */

const RUN = process.env["PROCESS_IT"] === "1";
const here = dirname(fileURLToPath(import.meta.url));
const IPC_CHILD = join(here, "..", "test", "ipc", "child.mjs");
const HELD_CHILD = join(here, "..", "test", "ipc", "hold.mjs");
const WAIT_CHILD = join(here, "..", "test", "ipc", "wait.ts");
const DEADLINE_CHILD = join(here, "..", "test", "ipc", "deadline.ts");
const STAGES = ["start", "ready", "stop intake", "drain", "close"];
const WINDOWS = process.platform === "win32";

interface Run {
  readonly child: ChildProcess;
  readonly lines: string[];
  /** This promise ends when the process exited and its output closed. */
  readonly closed: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  until(line: string): Promise<void>;
}

/** This function keeps each line of the stdout of a child. */
const watch = (child: ChildProcess): Run => {
  const lines: string[] = [];
  let rest = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    const parts = (rest + chunk).split(/\r?\n/);
    rest = parts.pop() ?? "";
    lines.push(...parts.filter((part) => part.length > 0));
  });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once("close", (code, signal) => resolve({ code, signal })),
  );
  const until = async (line: string): Promise<void> => {
    const end = Date.now() + 20_000;
    while (!lines.includes(line)) {
      if (Date.now() > end) throw new Error(`the child did not write "${line}" in 20 s: ${JSON.stringify(lines)}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  return { child, lines, closed, until };
};

describe.skipIf(!RUN)("a child under run() and the IPC message of its parent (SYS-21)", () => {
  it("stops through its staged shutdown at the message shutdown, with the exit code of SIGTERM", async () => {
    const run = watch(fork(IPC_CHILD, [], { stdio: ["ignore", "pipe", "inherit", "ipc"] }));
    await run.until("ready");
    run.child.send("shutdown");
    expect(await run.closed).toEqual({ code: 143, signal: null });
    expect(run.lines).toEqual(STAGES);
  }, 30_000);

  it("gets its staged shutdown from a SIGTERM of its parent on Linux, and not on Windows (the control)", async () => {
    const run = watch(fork(IPC_CHILD, [], { stdio: ["ignore", "pipe", "inherit", "ipc"] }));
    await run.until("ready");
    run.child.kill("SIGTERM");
    const end = await run.closed;
    if (WINDOWS) {
      // Windows ends the child at once, thus no stage occurs, and the exit code is not the code of the shutdown
      expect(run.lines).toEqual(["start", "ready"]);
      expect(end.code).not.toBe(143);
    } else {
      expect(end).toEqual({ code: 143, signal: null });
      expect(run.lines).toEqual(STAGES);
    }
  }, 30_000);
});

describe.skipIf(!RUN)("the hold of the process: a child whose only part is a worker (A14)", () => {
  it("stays alive until its exit, and on Linux a SIGTERM gives its teardown and the exit code", async () => {
    // no IPC channel and no socket: only the hold of the lifecycle keeps the child alive
    const run = watch(spawn(process.execPath, [HELD_CHILD], { stdio: ["ignore", "pipe", "inherit"] }));
    await run.until("iteration");
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(run.child.exitCode).toBeNull();
    expect(run.lines).toEqual(["ready", "iteration"]);
    run.child.kill("SIGTERM");
    const end = await run.closed;
    if (WINDOWS) expect(run.lines).toEqual(["ready", "iteration"]);
    else {
      expect(end).toEqual({ code: 143, signal: null });
      expect(run.lines).toEqual(["ready", "iteration", "teardown"]);
    }
  }, 30_000);
});

describe.skipIf(!RUN)("the waits that a caller awaits keep the process alive", () => {
  it("ends retry, a retrier and within in a child whose only work is each wait", async () => {
    // no socket, no IPC channel and no other timer: only the timer of each wait keeps the child alive
    const run = watch(spawn(process.execPath, [WAIT_CHILD], { stdio: ["ignore", "pipe", "inherit"] }));
    expect(await run.closed).toEqual({ code: 0, signal: null });
    expect(run.lines).toEqual(["retry ended at the try 2", "the retrier started its try", "within is late"]);
  }, 30_000);

  it("exits in the first wait on a clock with unref, with the code of a top-level await that does not settle (the control)", async () => {
    const run = watch(spawn(process.execPath, [WAIT_CHILD, "unref"], { stdio: ["ignore", "pipe", "ignore"] }));
    expect(await run.closed).toEqual({ code: 13, signal: null });
    expect(run.lines).toEqual([]);
  }, 30_000);
});

describe.skipIf(!RUN)("the deadline of a scope keeps the process alive (SYS-134)", () => {
  it("aborts the scope at its deadline in a child whose only work is the wait for the abort", async () => {
    // no socket, no IPC channel and no other timer: only the timer of the deadline keeps the child alive
    const run = watch(spawn(process.execPath, [DEADLINE_CHILD], { stdio: ["ignore", "pipe", "inherit"] }));
    expect(await run.closed).toEqual({ code: 0, signal: null });
    expect(run.lines).toEqual(["TimeoutError"]);
  }, 30_000);

  it("exits before the deadline on unrefClock(realClock), with the code of a top-level await that does not settle (the control)", async () => {
    const run = watch(spawn(process.execPath, [DEADLINE_CHILD, "unrefClock"], { stdio: ["ignore", "pipe", "ignore"] }));
    expect(await run.closed).toEqual({ code: 13, signal: null });
    expect(run.lines).toEqual([]);
  }, 30_000);
});

/** The suite of the contract sends real signals, and the comparison reads /proc: Linux only. */
const LINUX = process.platform === "linux";
const contract = JSON.parse(readFileSync(join(here, "..", "contract", "service-contract.json"), "utf8")) as ServiceContract;
const PILOT = join(here, "..", "pilot");
const NODE: Subject = { name: "Node.js", command: process.execPath, args: [join(here, "..", "test", "contract", "node-service.ts")] };
const RUST: Subject = { name: "Rust", command: join(PILOT, "target", "release", "service-pilot"), args: [] };
/** In CI, no cargo is a failure and not a skip: the gate of the pilot must not go away in silence. */
const CARGO = process.env["CI"] !== undefined || spawnSync("cargo", ["--version"]).status === 0;

/** A receiver gives this status to records that it cannot read. Another try gives the same answer. */
const REFUSED = 400;

/** This function gives the differences of one copy in the part of the suite that finds a fault. */
const partOf = async (subject: Subject, part: Fault["part"]): Promise<readonly string[]> => {
  if (part === "vectors") return vectorDifferences(subject, contract);
  if (part === "telemetry") return telemetryDifferences(subject, contract);
  if (part === "start") return failedStartDifferences(subject);
  if (part === "export") return exportDifferences(subject, contract, REFUSED);
  const scenario = contract.scenarios[part]!;
  return differencesOf(scenario, await live(subject, scenario, contract));
};

const buildPilot = (): void => {
  const built = spawnSync("cargo", ["build", "--release", "--locked"], { cwd: PILOT, encoding: "utf8" });
  if (built.status !== 0) throw new Error(`cargo ended with ${built.status}: ${built.error?.message ?? built.stderr}`);
};

for (const subject of [NODE, RUST])
  describe.skipIf(!RUN || !LINUX || (subject === RUST && !CARGO))(`the service contract on a real process: ${subject.name}`, () => {
    if (subject === RUST) beforeAll(buildPilot, 600_000);

    it("gives the answer of each vector", async () => {
      expect(await vectorDifferences(subject, contract)).toEqual([]);
    }, 30_000);

    it("exports the spans and the metrics of a request and of a loop", async () => {
      expect(await telemetryDifferences(subject, contract)).toEqual([]);
    }, 30_000);

    it("exports the span of a startup that failed, with its error", async () => {
      expect(await failedStartDifferences(subject)).toEqual([]);
    }, 30_000);

    it.each([REFUSED, ...contract.telemetry.export.retried.slice(-1)])("drops or sends again the spans of an export with the status %i, and keeps the later spans", async (status) => {
      expect(await exportDifferences(subject, contract, status)).toEqual([]);
    }, 60_000);

    it.each(contract.scenarios.map((scenario) => [scenario.name, scenario] as const))("lives: %s", async (_name, scenario) => {
      expect(differencesOf(scenario, await live(subject, scenario, contract))).toEqual([]);
    }, 60_000);

    const faults = (Object.entries(BREAKS) as [Break, Fault][]).filter(([, { only }]) => only === undefined || only === subject.name);
    it.each(faults)("finds the fault of a broken copy: %s", async (fault, { part, shows }) => {
      const copy: Subject = { ...subject, name: `${subject.name}, broken`, env: { SERVICE_BREAK: fault } };
      // another difference does not show that the suite sees the fault
      expect(await partOf(copy, part)).toContainEqual(expect.stringMatching(shows));
    }, 60_000);
  });

describe.skipIf(!RUN || !LINUX || !CARGO)("the two programs at three loads", () => {
  it("answers each request, and writes the table of the memory, the start time and the CPU time", async () => {
    buildPilot();
    // a published service is JavaScript, thus the strip of the types must not count in the start of the Node.js program.
    // The folder is in node_modules: Git ignores it, and the packages that stay outside the bundle resolve from it
    const outDir = join(here, "..", "node_modules", ".cache", "service-contract");
    mkdirSync(outDir, { recursive: true });
    await build({ config: false, entry: { "node-service": NODE.args[0]! }, outDir, format: "esm", platform: "node", dts: false, clean: false, logLevel: "warn", deps: { alwaysBundle: [/^@mark1russell7\/(algebra|quantity|service)/] } });
    const bundled: Subject = { ...NODE, args: [join(outDir, "node-service.mjs")] };
    const runs = await compare([bundled, RUST], [0, 100, 1000], 3, 8_000);
    const table = tableOf(runs);
    process.stdout.write(`${table}\n`);
    const summary = process.env["GITHUB_STEP_SUMMARY"];
    if (summary) appendFileSync(summary, `### The service contract: Node.js and Rust\n\n${table}\n`);
    expect(runs.filter(({ failures }) => failures > 0)).toEqual([]);
    expect(ruleDifferences(runs, NODE.name, RUST.name)).toEqual([]);
  }, 900_000);
});
