import { describe, expect, it } from "vitest";
import type { LabParts } from "./acts.ts";
import { dropDirection, kernelFacts, labActs, lostAtClock } from "./acts.ts";
import type { Cell, Target } from "./cell.ts";
import type { Lab, OpenLab } from "./lab.ts";
import { runCell } from "./run.ts";

const INJECT = "/opt/harness/inject";
const STAMP = '{"t0":5,"t1":9}';
const TARGET: Target = {
  image: "redis:7",
  port: 6379,
  ready: "Ready",
  settings: { set: ["redis-cli", "CONFIG", "SET"], get: ["redis-cli", "CONFIG", "GET"] },
  kill: ["killall", "-9", "redis-server"],
};

/** This function gives the parts of a lab with one router, and the log of each command with its place. */
const partsOf = (target: Target = TARGET) => {
  const log: string[] = [];
  const exec = (place: string) => async (argv: readonly string[]) => {
    log.push(`${place}: ${argv.join(" ")}`);
    return argv[0] === INJECT ? `a first line\n${STAMP}` : argv[0] === "sysctl" && argv[1] === "-n" ? "7" : "tcp-keepalive\n60";
  };
  const admins: string[] = [];
  const parts: LabParts = {
    target,
    server: exec("server"),
    client: exec("client"),
    injector: exec("injector"),
    async targetAdmin() {
      admins.push("start");
      return exec("target-admin");
    },
    targetIp: "10.0.1.2",
    targetPeer: "10.0.1.3",
    devices: { client: "eth0", target: "eth9" },
    hops: [
      { name: "gw", kind: "router", exec: exec("gw"), peer: { client: "10.0.0.2", target: "10.0.1.2:6379" }, devices: { client: "lan", target: "wan" } },
    ],
  };
  return { acts: labActs(parts), log, admins };
};

describe("the acts of a lab over its parts", () => {
  it("puts a fault at an end and at a router in the namespace of its place, with the stamp of the injector", async () => {
    const { acts, log } = partsOf();
    expect(await acts.fault("blackhole")).toEqual({ t0: 5, t1: 9 });
    await acts.fault("rst", "client");
    await acts.fault("blackhole", { hop: "gw", toward: "target" });
    await acts.lift("blackhole", { hop: "gw", toward: "client" });
    await acts.heal({ hop: "gw", toward: "target" }, 12.6);
    expect(log).toEqual([
      `injector: ${INJECT} blackhole 10.0.1.3`,
      `client: ${INJECT} rst 10.0.1.2`,
      `gw: ${INJECT} blackhole 10.0.1.2 --via wan`,
      `gw: ${INJECT} clear 10.0.0.2 --via lan`,
      `gw: ${INJECT} clear 10.0.1.2 --at 13 --via wan`,
    ]);
    await expect(acts.fault("rst", { hop: "other", toward: "target" })).rejects.toThrow("no hop other");
  });

  it("removes a stall of one direction with the direction of its rule, at its instant", async () => {
    const { acts, log } = partsOf();
    for (const [drops, at] of [["to-client", "target"], ["to-server", { hop: "gw", toward: "target" }]] as const) {
      const direction = dropDirection(drops, at);
      await acts.fault("blackhole", at, { direction: direction! });
      await acts.heal(at, 12.6, { direction: direction! });
    }
    expect(log).toEqual([
      `injector: ${INJECT} blackhole 10.0.1.3 --direction out`,
      `injector: ${INJECT} clear 10.0.1.3 --at 13 --direction out`,
      `gw: ${INJECT} blackhole 10.0.1.2 --direction out --via wan`,
      `gw: ${INJECT} clear 10.0.1.2 --at 13 --direction out --via wan`,
    ]);
  });

  it("gives the direction of a drop relative to the namespace of its rule", () => {
    const at = { client: "client", target: "target", near: { hop: "gw", toward: "client" }, far: { hop: "gw", toward: "target" } } as const;
    expect(Object.values(at).map((place) => dropDirection("to-server", place))).toEqual(["out", "in", "in", "out"]);
    expect(Object.values(at).map((place) => dropDirection("to-client", place))).toEqual(["in", "out", "out", "in"]);
    expect(dropDirection(undefined, "target")).toBeUndefined();
  });

  it("puts netem and the offload on the device of each place", async () => {
    const { acts, log } = partsOf();
    await acts.netem("delay 20ms");
    await acts.netem(null, "client");
    await acts.offload(false, { hop: "gw", toward: "client" });
    expect(log).toEqual([
      `injector: ${INJECT} netem eth9 delay 20ms`,
      `client: ${INJECT} clear-netem eth0`,
      `gw: ${INJECT} offload lan off`,
      `gw: ${INJECT} offload wan off`,
    ]);
  });

  it("starts the admin of the target only for a sysctl of the target", async () => {
    const { acts, admins } = partsOf();
    expect(await acts.targetSysctl({})).toEqual({});
    expect(admins).toEqual([]);
    expect(await acts.targetSysctl({ "net.ipv4.tcp_retries2": "7" })).toEqual({ "net.ipv4.tcp_retries2": "7" });
    expect(admins).toEqual(["start"]);
  });

  it("reads a setting back, and tells when the target names no command", async () => {
    const { acts } = partsOf();
    expect(await acts.configure({ "tcp-keepalive": "60" })).toEqual({ "tcp-keepalive": "60" });
    await expect(acts.serverClose()).rejects.toThrow("names no way to close its clients");
    const { settings: _, kill: __, ...bare } = TARGET;
    const without = partsOf(bare).acts;
    expect(await without.configure({})).toEqual({});
    await expect(without.configure({ a: "1" })).rejects.toThrow("names no way to set its settings");
    await expect(without.kill()).rejects.toThrow("names no way to kill its server");
  });

  it("gives the lost records of the next clock line only", async () => {
    const records = [{ ev: "clock", mono: 1, lost: 1 }] as unknown as Parameters<typeof lostAtClock>[0] & unknown[];
    const next = lostAtClock(records);
    records.push({ ev: "clock", mono: 2, lost: 3 });
    expect(await next).toBe(3);
  });

  it("reads HZ from the configuration of the kernel, or from its jiffies", async () => {
    const machine = (config: string | null) => async (argv: readonly string[]) => {
      if (argv[0] === "zcat" && config === null) throw new Error("no such file");
      return argv[0] === "zcat" ? config! : argv[0] === "sh" ? "0 0\n1000000000 250" : "x";
    };
    expect(await kernelFacts(machine("CONFIG_HZ=1000"))).toMatchObject({ hz: "1000", hzFrom: "config", kernel: "x" });
    expect(await kernelFacts(machine(null))).toMatchObject({ hz: "250", hzFrom: "measured" });
  });
});

describe("a cell on the lab of its caller", () => {
  const cell: Cell = {
    name: "one",
    target: TARGET,
    sysctls: {},
    probe: { mode: "idle", keepalive: true },
    fault: "blackhole",
    prediction: { detects: false, window: { value: 1, unit: "s" } },
    runs: 1,
    environments: 1,
    targetSetup: [["true"]],
  };

  it("opens each environment with the function of the caller, and closes it when a step fails", async () => {
    const opened: unknown[] = [];
    let closed = 0;
    const open: OpenLab = async (...args) => {
      opened.push(args);
      return {
        configure: async () => {
          throw new Error("no such command");
        },
        close: async () => {
          closed += 1;
        },
      } as unknown as Lab;
    };
    await expect(runCell(cell, () => {}, { open })).rejects.toThrow("no such command");
    expect(opened).toEqual([[TARGET, "tcp", undefined, [["true"]], {}]]);
    expect(closed).toBe(1);
  });

  it("puts in, ends and lifts a stall with the direction of its cell", async () => {
    const calls: unknown[] = [];
    let healed = true;
    const stamp = { t0: 2e9, t1: 2e9 };
    const nothing = async () => ({});
    const lab = {
      ...Object.fromEntries(["configure", "targetSysctl", "warm", "sysctl", "namespaceSetup", "hostSysctl", "forget", "close"].map((name) => [name, nothing])),
      manifest: async () => ({ hz: null }),
      restoreHost: async () => [],
      settle: async () => 0,
      fault: async (...args: unknown[]) => {
        calls.push(["fault", ...args]);
        return stamp;
      },
      heal: async (...args: unknown[]) => {
        calls.push(["heal", ...args]);
        if (!healed) throw new Error("no heal");
        return stamp;
      },
      lift: async (...args: unknown[]) => void calls.push(["lift", ...args]),
      probe: async () => {
        const events = [
          { ev: "connected", t: 1e9, local: "10.0.0.2:40000" },
          { ev: "ready", t: 1.1e9 },
          { ev: "sent", t: 1.5e9 },
          { ev: "sent", t: 3e9 },
          { ev: "data", t: 5e9 },
        ];
        return { events, go: nothing, stop: nothing, until: async (kinds: readonly string[]) => events.find((event) => kinds.includes(event.ev)) };
      },
      kernel: [],
      netns: { client: 1, target: 2 },
      middlebox: [],
      server: [],
      topology: null,
    } as unknown as Lab;
    const stall = { ...cell, fault: "stall", stall: { value: 1, unit: "s" }, probe: { mode: "inflight" } } as unknown as Cell;
    const oneWay = { direction: "out" };
    // a warm-up run and one counted run
    const twice = (...acts: unknown[]) => [...acts, ...acts];

    await runCell({ ...stall, drops: "to-client" }, () => {}, { open: async () => lab });
    expect(calls).toEqual(twice(["fault", "blackhole", "target", oneWay], ["heal", "target", 4e9, oneWay]));

    // with no heal, the lift removes the rules of the same direction
    calls.length = 0;
    healed = false;
    await runCell({ ...stall, drops: "to-client" }, () => {}, { open: async () => lab }).catch(() => undefined);
    expect(calls).toContainEqual(["lift", "blackhole", "target", oneWay]);

    calls.length = 0;
    healed = true;
    await runCell(stall, () => {}, { open: async () => lab });
    expect(calls).toEqual(twice(["fault", "blackhole", "target", {}], ["heal", "target", 4e9, {}]));
  }, 30_000);

  it("refuses a cell that opens a lab of its own", async () => {
    const open: OpenLab = () => Promise.reject(new Error("opened"));
    const group = { ...cell, group: {} } as unknown as Cell;
    await expect(runCell(group, () => {}, { open })).rejects.toThrow("a cell with group opens a lab of its own");
  });
});
