import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AT_LOAD, browserEntries, browserFiles, entryFiles, PACKAGE, stopOf, testFiles } from "../test/browser/files.ts";
import type { PageMove } from "../test/page/ways.ts";
import { WAYS } from "../test/page/ways.ts";

// The floor of the browser gate. The gate operates each test file that reaches no module of Node.
// A test that gets such an import leaves the list with no error in the gate, and then this floor fails.

/** These files must be in the gate: the tests of the scope, the clock, the heartbeat, the backoff, the channel, the limiter, the loops, the lifecycle and the ports of a page. */
const FLOOR = [
  "src/backoff.test.ts",
  "src/browser-entries.test.ts",
  "src/browser/browser.test.ts",
  "src/browser/ways.test.ts",
  "src/channel-turns.test.ts",
  "src/channel.test.ts",
  "src/clock.test.ts",
  "src/heartbeat.test.ts",
  "src/lifecycle-permutations.test.ts",
  "src/lifecycle.test.ts",
  "src/limiter-in-flight.test.ts",
  "src/limiter-machine.test.ts",
  "src/limiter-quota.test.ts",
  "src/limiter-sync.test.ts",
  "src/limiter-units.test.ts",
  "src/limiter.test.ts",
  "src/loop-laws.test.ts",
  "src/loop.test.ts",
  "src/retrier.test.ts",
  "src/schedule.test.ts",
  "src/scope-laws.test.ts",
  "src/scope.test.ts",
  "src/throttle.test.ts",
];

/** This function gives the stop of a file of the folder of the examples. */
const example = (name: string) => stopOf(join(PACKAGE, "test", "browser", "examples", name));

describe("the list of the browser gate", () => {
  it("holds each file of the floor: no import of it reaches a module of Node", () => {
    const files = testFiles();
    // the message of a failure is the module and the path to it
    expect(FLOOR.map((name) => [name, files.has(name) ? files.get(name) : "no such file"])).toEqual(FLOOR.map((name) => [name, undefined]));
    expect(browserFiles()).toEqual(expect.arrayContaining(FLOOR));
  });

  it("holds no file that takes a module of Node itself, for example this one", () => {
    const files = testFiles();
    expect(files.get("src/browser-gate.test.ts")).toEqual({ what: "node:fs", path: ["src/browser-gate.test.ts"] });
    expect(browserFiles()).not.toContain("src/browser-gate.test.ts");
  });
});

describe("the entries that a browser can load", () => {
  /** This function reads a file of the package. */
  const read = (name: string): string => readFileSync(join(PACKAGE, name), "utf8");

  it("are the entries that browser-entries.test.ts loads", () => {
    const loaded = [...read("src/browser-entries.test.ts").matchAll(/^ {2}"([^"]+)": \(\) => import\("\.\/([^"]+)"\),$/gm)].map((match) => [match[1], `./src/${match[2]}`]);
    const { exports } = JSON.parse(read("package.json")) as { readonly exports: Readonly<Record<string, string>> };
    expect(loaded).toEqual(browserEntries().map((name) => [name, exports[name]]));
  });

  it("are the entries that the README names, in three lists", () => {
    const lines = read("README.md").split("\n");
    const starts = ["- **They operate as they are:** ", "- **They load, and a client loads its driver at the connect:** ", "- **They do not load, because they need a module or a global of Node:** "];
    const lists = starts.map((start) => lines.find((line) => line.startsWith(start))?.slice(start.length) ?? "");
    const named = lists.map((list) => [...list.matchAll(/`([^`]+)`/g)].map((match) => (match[1] === "." ? "." : `.${match[1]}`)));
    const facts = [...entryFiles()];
    expect(named).toEqual([
      facts.filter(([, { stop, atCall }]) => stop === undefined && atCall.length === 0).map(([name]) => name),
      facts.filter(([, { stop, atCall }]) => stop === undefined && atCall.length > 0).map(([name]) => name),
      facts.filter(([, { stop }]) => stop !== undefined).map(([name]) => name),
    ]);
  });

  it("have the ways to close a page in the README, each with its event", () => {
    const cells = (move: PageMove): string => `\`${move.type}\`, \`persisted: ${move.persisted}\``;
    const rows = WAYS.map(({ name, closes, returns }) => `| ${name} | ${cells(closes)} | \`${closes.to}\` | ${returns === null ? "none" : cells(returns)} |`);
    expect(read("README.md").split("\n")).toEqual(expect.arrayContaining(rows));
  });

  it("have a cause when they do not load, and a list of the drivers that load at a call", () => {
    const facts = entryFiles();
    expect(facts.get("./thread")?.stop).toEqual({ what: "node:worker_threads", path: ["src/thread.ts"] });
    // this entry imports no module of Node, but it makes a `Buffer` at its load
    expect(facts.get("./grpc")?.stop).toEqual({ what: "Buffer", path: ["src/grpc.ts", "src/grpc/client.ts"] });
    expect(facts.get("./websocket")).toEqual({ stop: undefined, atCall: ["node:dns/promises", "node:net", "ws"] });
    expect(facts.get("./clock")).toEqual({ stop: undefined, atCall: [] });
  });
});

describe("the query of the browser gate", () => {
  it("finds a module of Node through a helper, with the path to it", () => {
    expect(example("through-helper.ts")).toEqual({
      what: "node:net",
      path: ["test/browser/examples/through-helper.ts", "test/browser/examples/helper.ts"],
    });
  });

  it("finds a module of Node in a package, also with no prefix", () => {
    const stop = example("through-package.ts");
    expect(stop?.what).toBe("async_hooks");
    expect(stop?.path[0]).toBe("test/browser/examples/through-package.ts");
  });

  it("finds a global that only Node has", () => {
    expect(example("global.ts")).toEqual({ what: "Buffer", path: ["test/browser/examples/global.ts"] });
  });

  it("finds such a global in a helper of a test, with the path to it", () => {
    expect(example("through-global.ts")).toEqual({
      what: "Buffer",
      path: ["test/browser/examples/through-global.ts", "test/browser/examples/global.ts"],
    });
  });

  it("finds a global that shipped code reads at its load, also \`process.env\`, and not one that a function reads", () => {
    const found = (source: string): string | undefined => AT_LOAD.exec(source)?.[1];
    expect(found('export const LEVEL = process.env["LEVEL"] ?? "info";')).toBe("process");
    expect(found("const NONE = Buffer.alloc(0);")).toBe("Buffer");
    expect(found("export const level = () => process.env.LEVEL;")).toBeUndefined();
    expect(found("const host = globalThis.process.env;")).toBeUndefined();
  });

  it("does not stop at a type, a comment, a text, a read of process.env or a package that a browser can load", () => {
    expect(example("clean.ts")).toBeUndefined();
  });
});
