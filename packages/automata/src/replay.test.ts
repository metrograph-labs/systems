import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as root from "./index.ts";
import type { Machine } from "./machine.ts";
import { machineProblems } from "./machine.ts";
import type { Transition } from "./replay.ts";
import { NO_EVENT, recordTrace, replay, watchFields } from "./replay.ts";
import { machineSchema } from "./schema.ts";

/** A machine of another program, with its own names: a door, with "*" for each state that is not final. */
const DOOR: Machine = {
  format: "mark1russell7.machine/1",
  id: "example.machine.door",
  title: "A door",
  layer: "self",
  version: "1.0.0",
  sources: [{ ref: "a test", rung: "derived" }],
  states: { CLOSED: { initial: true }, OPEN: {}, LOCKED: {}, GONE: { final: true } },
  events: { open: { kind: "app" }, close: { kind: "app" }, lock: { kind: "app" }, unlock: { kind: "app" }, burn: { kind: "local" } },
  knobs: {},
  timers: {},
  transitions: [
    { id: "open", from: "CLOSED", on: "open", to: "OPEN" },
    { id: "close", from: "OPEN", on: ["close", "lock"], to: "CLOSED" },
    { id: "lock", from: "CLOSED", on: "lock", to: "LOCKED" },
    { id: "unlock", from: "LOCKED", on: "unlock", to: "CLOSED" },
    { id: "burn", from: "*", on: "burn", to: "GONE" },
  ],
};

const step = (instance: string, from: string, on: string, to: string, machine = DOOR.id): Transition => ({ machine, instance, from, on, to });

describe("replay: a trace against a machine document with its own names", () => {
  it("is a valid document", () => {
    expect(machineSchema.safeParse(DOOR).success).toBe(true);
    expect(machineProblems(DOOR)).toEqual([]);
  });

  it("accepts a trace that the document permits, each instance on its own, with the state * and a list of events", () => {
    const trace = [
      step("front", "CLOSED", "open", "OPEN"),
      step("back", "CLOSED", "lock", "LOCKED"),
      step("front", "OPEN", "lock", "CLOSED"),
      step("back", "LOCKED", "burn", "GONE"),
      step("front", "CLOSED", "burn", "GONE"),
    ];
    expect(replay(DOOR, trace)).toEqual([]);
  });

  it("gives each disagreement: a transition that the document does not have, a jump, and a state that is not in it", () => {
    expect(replay(DOOR, [step("front", "CLOSED", "unlock", "OPEN")])).toEqual([
      "front: example.machine.door has no transition from CLOSED on unlock to OPEN",
    ]);
    expect(replay(DOOR, [step("front", "CLOSED", "open", "OPEN"), step("front", "CLOSED", "open", "OPEN")])).toEqual([
      "front: the runtime left CLOSED on open, but the replay is in OPEN",
    ]);
    expect(replay(DOOR, [step("front", "AJAR", "close", "CLOSED")])).toEqual([
      "front: the state AJAR is not in example.machine.door",
      "front: example.machine.door has no transition from AJAR on close to CLOSED",
    ]);
    // a final state leaves on nothing, not even on "*"
    expect(replay(DOOR, [step("front", "GONE", "burn", "GONE")])).toEqual([
      "front: example.machine.door has no transition from GONE on burn to GONE",
    ]);
  });

  it("replays only the transitions of one machine, by its name, when the options name it", () => {
    const trace = [step("front", "CLOSED", "open", "OPEN"), step("front", "UP", "go", "DOWN", "example.machine.lift")];
    expect(replay(DOOR, trace)).toHaveLength(2);
    expect(replay(DOOR, trace, { machine: DOOR.id })).toEqual([]);
    expect(replay(DOOR, trace, { machine: "nothing" })).toEqual([]);
  });

  it("takes a document with only the parts that it reads, and a trace without names or times", () => {
    const doc = { id: "tiny", states: { A: {}, B: {} }, transitions: [{ id: "go", from: "A", on: "go", to: "B" }] };
    expect(replay(doc, [{ instance: "x", from: "A", on: "go", to: "B" }])).toEqual([]);
  });

  it("is in the root of the package too", () => {
    expect(root.replay).toBe(replay);
  });
});

const here = dirname(fileURLToPath(import.meta.url));

/** This function follows the imports of a module that load code at run time, and gives the packages that it reaches. */
const packagesOf = (entry: string): string[] => {
  const files = new Set<string>();
  const packages = new Set<string>();
  const visit = (file: string): void => {
    if (files.has(file)) return;
    files.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(/^(import|export)\s+(type\s+)?[^;]*?from\s+"([^"]+)"/gms)) {
      if (match[2] !== undefined) continue;
      if (match[3]!.startsWith(".")) visit(resolve(dirname(file), match[3]!));
      else packages.add(match[3]!);
    }
  };
  visit(join(here, entry));
  return [...packages].sort();
};

describe("the entry @mark1russell7/automata/replay", () => {
  it("loads no other package: no zod, no quantity", () => {
    expect(packagesOf("replay.ts")).toEqual([]);
  });
});

describe("the entries of the package", () => {
  it("load zod only from the entry @mark1russell7/automata/schema", () => {
    expect(packagesOf("index.ts")).toEqual(["@mark1russell7/quantity"]);
    expect(packagesOf("schema.ts")).toEqual(["@mark1russell7/quantity/schema", "zod"]);
  });

  it("load only quantity from the entry @mark1russell7/automata/run: no zod", () => {
    expect(packagesOf("run.ts")).toEqual(["@mark1russell7/quantity"]);
  });
});

/** This function gives a recorder of a door with a manual task queue: `tick` ends the current task. */
const doorRecorder = (start = "closed") => {
  const queue: (() => void)[] = [];
  const view = { closed: "CLOSED", open: "OPEN", locked: "LOCKED", gone: "GONE" };
  let time = 0;
  const recorder = recordTrace({ instance: "door-1", machine: "door", view, start, now: () => time++, defer: (run) => queue.push(run) });
  const tick = (): void => {
    for (const run of queue.splice(0)) run();
  };
  return { recorder, tick };
};

describe("the trace recorder", () => {
  it("gives the change before an event to the event, and a change after the last event of a task to that event", () => {
    const { recorder, tick } = doorRecorder();
    recorder.change("open");
    recorder.event("open");
    tick();
    recorder.event("close");
    recorder.change("closed");
    const trace = recorder.transitions();
    expect(trace).toEqual([
      { machine: "door", instance: "door-1", from: "CLOSED", on: "open", to: "OPEN", at: 0 },
      { machine: "door", instance: "door-1", from: "OPEN", on: "close", to: "CLOSED", at: 1 },
    ]);
    expect(replay(DOOR, trace)).toEqual([]);
  });

  it("gives the first of two changes before an event to the event before them, as a call that the runtime ends at once", () => {
    const { recorder } = doorRecorder("open");
    recorder.event("close");
    recorder.change("closed");
    recorder.change("locked");
    recorder.event("lock");
    expect(recorder.transitions().map(({ from, on, to }) => `${from} ${on} ${to}`)).toEqual(["OPEN close CLOSED", "CLOSED lock LOCKED"]);
  });

  it("gives a cause event only the changes after it, also when a second event follows in the same task", () => {
    // A runtime reads two frames in one task: the first opens the door, the second changes nothing.
    const { recorder } = doorRecorder();
    recorder.event("open", "cause");
    recorder.change("open");
    recorder.event("knock", "cause");
    expect(recorder.transitions().map(({ from, on, to }) => `${from} ${on} ${to}`)).toEqual(["CLOSED open OPEN", "OPEN knock OPEN"]);
  });

  it("gives the change before an emitted event to that event, after a cause event in the same task", () => {
    const { recorder } = doorRecorder("open");
    recorder.event("close", "cause");
    recorder.change("closed");
    recorder.change("locked");
    recorder.event("lock");
    expect(recorder.transitions().map(({ from, on, to }) => `${from} ${on} ${to}`)).toEqual(["OPEN close CLOSED", "CLOSED lock LOCKED"]);
  });

  it("gives an event with no change of its own a transition to the same state", () => {
    const { recorder } = doorRecorder();
    recorder.event("unlock");
    recorder.change("open");
    recorder.event("open");
    expect(recorder.transitions().map(({ from, on, to }) => `${from} ${on} ${to}`)).toEqual(["CLOSED unlock CLOSED", "CLOSED open OPEN"]);
  });

  it("gives a task with a change and no event a transition on NO_EVENT, which the replay refuses", () => {
    const { recorder, tick } = doorRecorder();
    recorder.change("open");
    tick();
    recorder.change("open");
    const trace = recorder.transitions();
    expect(trace).toEqual([{ machine: "door", instance: "door-1", from: "CLOSED", on: NO_EVENT, to: "OPEN" }]);
    expect(replay(DOOR, trace)).toEqual([`door-1: example.machine.door has no transition from CLOSED on ${NO_EVENT} to OPEN`]);
  });

  it("keeps a value with no state of the view as it is, and the replay names it", () => {
    const { recorder } = doorRecorder();
    recorder.change("ajar");
    recorder.event("open");
    expect(replay(DOOR, recorder.transitions())).toEqual(["door-1: example.machine.door has no transition from CLOSED on open to ajar"]);
  });

  it("ends a task at the end of its microtask by default", async () => {
    const recorder = recordTrace({ instance: "door-2", view: { closed: "CLOSED", open: "OPEN" }, start: "closed" });
    recorder.change("open");
    recorder.event("open");
    await Promise.resolve();
    recorder.change("closed");
    expect(recorder.transitions().map(({ from, on, to }) => `${from} ${on} ${to}`)).toEqual(["CLOSED open OPEN", `OPEN ${NO_EVENT} CLOSED`]);
  });
});

describe("the watch of the fields of an object", () => {
  it("calls back with the value of the fields at each write, and keeps the value of each field", () => {
    const socket: { readyState: string; upgrading: boolean } = { readyState: "opening", upgrading: false };
    const seen: string[] = [];
    expect(watchFields(socket, ["readyState", "upgrading"], (value) => seen.push(value))).toBe("opening");
    socket.readyState = "open";
    socket.upgrading = true;
    socket.readyState = "closed";
    socket.upgrading = false;
    expect(seen).toEqual(["open", "open upgrading", "closed upgrading", "closed"]);
    expect(socket.readyState).toBe("closed");
    expect(socket.upgrading).toBe(false);
  });
});
