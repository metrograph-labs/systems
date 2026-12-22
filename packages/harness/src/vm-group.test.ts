import { describe, expect, it } from "vitest";
import { GROUP_NODES, VM_BOOT_FORMAT, linkedNode, nodeOf, qemuArgs } from "./vm.ts";
import { VM_CLOCK_STEPS } from "./vm-faults.ts";
import { VM_GROUP_FORMAT, VM_GROUP_LEASE_SYSTEMS, VM_GROUP_SUBJECTS, runVmGroup, stallOf, type VmGroupHost, type VmGroupPlan } from "./vm-group.ts";

const acksAt = (...times: readonly number[]) => times.map((at, seq) => ({ seq, at }));

describe("the time with no acknowledgement", () => {
  it("starts at the last acknowledgement before the fault, and ends at the next one", () => {
    expect(stallOf(acksAt(100, 990, 2_500, 2_510, 2_900), 1_000, 3_000)).toBe(1_510);
  });

  it("does not count a slow write before the fault", () => {
    expect(stallOf(acksAt(100, 950, 1_010, 1_020), 1_000, 1_100)).toBe(80);
  });

  it("is the full window when no write passes after the fault", () => {
    expect(stallOf(acksAt(100, 990), 1_000, 9_000)).toBe(8_010);
    expect(stallOf([], 1_000, 9_000)).toBe(8_000);
  });
});

describe("the two guests of a group", () => {
  it("have their own files, ports and MAC addresses, and join on one port of the runner", () => {
    const { base, fault } = GROUP_NODES;
    for (const key of ["name", "drive", "console", "pid", "sshPort"] as const) expect(base[key]).not.toBe(fault[key]);
    expect(base.link).toMatchObject({ mode: "listen", port: fault.link!.port });
    expect(fault.link).toMatchObject({ mode: "connect" });
    expect(base.link!.mac).not.toBe(fault.link!.mac);
    expect(qemuArgs("/o", 2, fault)).toContain(`socket,id=net1,connect=127.0.0.1:${fault.link!.port}`);
  });

  it("take the initrd of a guest with its own kernel", () => {
    const node = linkedNode("one", 2230, { mode: "listen", port: 47_009, mac: "52:54:00:00:09:01" });
    expect(node).not.toHaveProperty("forwards");
    expect(nodeOf({ name: "own", dockerfile: "D", kernel: "disk", ready: ["true"] }, node)).toEqual({ ...node, initrd: "initrd.img" });
  });
});

/** Two guests of the test: one program of Node for each command. The side `fault` lost two of the ten writes. */
const GUEST = `
const [member, command, input, more] = process.argv.slice(1);
const ids = ${JSON.stringify(VM_GROUP_SUBJECTS)};
if (command === process.env.BROKEN) process.exit(3);
if (command === "write") {
  console.log("ready");
  for (let seq = 0; seq < 10; seq++) for (const id of ids) console.log("ack " + id + " " + seq);
  setInterval(() => {}, 1000);
} else if (command === "read") console.log(JSON.stringify(ids.map((subject) => ({ subject, seqs: member === "base" ? [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] : [0, 1, 2, 3, 4, 5, 6, 7], repaired: false, error: null }))));
else if (command === "hold") console.log(JSON.stringify({ askedAt: { "etcd-group": 11.5, "redis-primary": 12, "redis-replica": 13 }, term: 4 }));
else if (command === "watch") console.log(JSON.stringify({ leases: more.split(",").map((at, index) => ({ system: ${JSON.stringify(VM_GROUP_LEASE_SYSTEMS)}[index], heldMs: Number(at) })), term: 4 }));
else if (command === "step") console.log(JSON.stringify({ measuredMs: Number(input) }));
else console.log("null");
`;
const PLAN: VmGroupPlan = { powerOffs: 1, clockRounds: 1, writeMs: 300, afterMs: 300 };

describe("the order of the faults of a group", () => {
  const hostOf = (log: string[], broken = "none"): VmGroupHost => ({
    command: (member, words) => {
      log.push([member, ...words].join(" "));
      return ["env", `BROKEN=${broken}`, process.execPath, "-e", GUEST, "--", member, ...words];
    },
    boot: (member) => {
      log.push(`${member} boot`);
      return Promise.resolve({ format: VM_BOOT_FORMAT, ms: 7_000, kernel: "6.18.60" });
    },
    cut: (member) => {
      log.push(`${member} cut`);
      return Promise.resolve();
    },
  });

  it("steps the clock of the guest fault, then cuts its power, and reads each side", async () => {
    const log: string[] = [];
    const group = await runVmGroup(hostOf(log), PLAN);
    const steps = VM_CLOCK_STEPS.flatMap((step) => [`base hold step-0-${step}`, `base watch step-0-${step} 11.5,12,13`, `fault step ${step}`]);
    const start = ["base boot", "base net", "fault boot", "fault net", "base up", "fault up", "base lead"];
    expect(log).toEqual([...start, ...steps, "base up", "fault up", "base lead", "base write", "fault cut", "base read without", "fault boot", "fault net", "fault read return", "base read return"]);
    expect(group).toMatchObject({ format: VM_GROUP_FORMAT, error: null, clockSteps: VM_CLOCK_STEPS.map((stepMs) => ({ index: 0, stepMs, measuredMs: stepMs, terms: [4, 4] })) });
    expect(group.boots).toHaveLength(2);
    const [run] = group.powerOffs;
    expect(run!.without.map((loss) => [loss.subject, loss.acked, loss.lost])).toEqual(VM_GROUP_SUBJECTS.map((id) => [id, 10, 0]));
    expect(run!.fault.map((loss) => [loss.subject, loss.lost, loss.tail])).toEqual(VM_GROUP_SUBJECTS.map((id) => [id, 2, true]));
    // the writers of the test stop at once, thus the time with no acknowledgement holds the full window
    expect(run!.stallMs).toBeGreaterThanOrEqual(PLAN.afterMs);
  }, 60_000);

  it("keeps the power-off when the step of the clock fails, and names the failure", async () => {
    const group = await runVmGroup(hostOf([], "hold"), PLAN);
    expect(group.error).toBe("clock step of a member: the command hold step-0-0 of the guest gave status 3");
    expect(group.clockSteps).toEqual([]);
    expect(group.powerOffs).toHaveLength(1);
  }, 60_000);

  it("applies no fault when a guest does not start", async () => {
    const log: string[] = [];
    const group = await runVmGroup(hostOf(log, "net"), PLAN);
    expect(group.error).toBe("boot of the group: the command net of the guest gave status 3");
    expect(log).toEqual(["base boot", "base net"]);
  }, 60_000);
});
