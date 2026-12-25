import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { browserFiles, PACKAGE, stopOf, testFiles } from "../test/browser/files.ts";

// The floor of the browser gate (SYS-135, part 1). The gate operates each test file that reaches no module of Node.
// A test that gets such an import leaves the list with no error in the gate, and then this floor fails.

/** These files must be in the gate: the tests of the scope, the clock, the heartbeat, the backoff, the channel, the limiter and the loops. */
const FLOOR = [
  "src/backoff.test.ts",
  "src/channel-turns.test.ts",
  "src/channel.test.ts",
  "src/clock.test.ts",
  "src/heartbeat.test.ts",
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
    expect(files.get("src/browser-gate.test.ts")).toEqual({ what: "node:path", path: ["src/browser-gate.test.ts"] });
    expect(browserFiles()).not.toContain("src/browser-gate.test.ts");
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

  it("does not stop at a type, a comment, a text, a read of process.env or a package that a browser can load", () => {
    expect(example("clean.ts")).toBeUndefined();
  });
});
