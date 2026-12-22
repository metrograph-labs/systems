import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NODE0, VM_BOOT_FORMAT, cutPower, isAlive } from "./vm.ts";
import { VM_CLOCK_STEPS, VM_FAULTS_FORMAT, VM_LEASE_TTL_MS, VM_STEP_AFTER_MS, VM_SUBJECTS, ackOf, lossOf, runVmFaults, type VmFaultHost, type VmFaultPlan } from "./vm-faults.ts";

const present = (seqs: readonly number[]) => ({ subject: "redis-no", seqs, repaired: false, error: null });
const acks = [0, 1, 2, 3].map((seq) => ({ seq, at: 1_000 + seq * 100 }));

describe("the writes that a fault loses", () => {
  it("reads only a full line of an acknowledged write", () => {
    expect(ackOf("ack redis-no 17")).toEqual({ subject: "redis-no", seq: 17 });
    for (const line of ["ready", "ack redis-no", "ack redis-no 1x", "redis-no stopped at the write 4: ECONNRESET"]) expect(ackOf(line)).toBeNull();
  });

  it("gives the age of the oldest lost write, and tells if the loss is a tail", () => {
    expect(lossOf("redis-no", acks, present([0, 1]), 1_350)).toMatchObject({ acked: 4, ackedMs: 300, lastAckMs: -50, lost: 2, lostMs: 150, tail: true });
    expect(lossOf("redis-no", acks, present([0, 1, 3]), 1_350)).toMatchObject({ lost: 1, lostMs: 150, tail: false });
  });

  it("does not count a write that the server has and the runner does not", () => {
    expect(lossOf("redis-no", acks, present([0, 1, 2, 3, 4]), 1_350)).toMatchObject({ acked: 4, lost: 0, lostMs: null, tail: true });
  });

  it("counts each write as lost when the server gave no read", () => {
    expect(lossOf("redis-no", acks, undefined, 1_350)).toMatchObject({ lost: 4, lostMs: 350, error: "the guest gave no read of this server" });
  });

  it("gives the age 0 to an acknowledgement that arrived after the fault", () => {
    expect(lossOf("redis-no", acks, present([0, 1, 2]), 1_250)).toMatchObject({ lost: 1, lostMs: 0, lastAckMs: 50 });
  });
});

describe("the servers and the steps of the faults", () => {
  it("gives each server its own ID and port", () => {
    expect(new Set(VM_SUBJECTS.map((each) => each.id)).size).toBe(VM_SUBJECTS.length);
    expect(new Set(VM_SUBJECTS.map((each) => each.port)).size).toBe(VM_SUBJECTS.length);
    // etcd takes its port in a URL, and each other server takes the number
    for (const { args, port } of VM_SUBJECTS) expect(args.some((each) => each === String(port) || each.endsWith(`:${port}`))).toBe(true);
  });

  it("gives a server of two ports the port after its own, and no other server has it", () => {
    const peers = VM_SUBJECTS.filter((each) => each.server === "etcd").map((each) => each.port + 1);
    expect(peers.length).toBeGreaterThan(0);
    expect(new Set([...VM_SUBJECTS.map((each) => each.port), ...peers]).size).toBe(VM_SUBJECTS.length + peers.length);
  });

  it("gives each write of MongoDB its option j, and no other server has the option", () => {
    for (const { server, journal } of VM_SUBJECTS) expect(journal === undefined).toBe(server !== "mongodb");
    expect(VM_SUBJECTS.filter((each) => each.server === "mongodb").map((each) => each.journal)).toEqual([true, false]);
  });

  it("has a control, a step past the end of a lease, and a step back", () => {
    expect(VM_CLOCK_STEPS).toContain(0);
    expect(Math.max(...VM_CLOCK_STEPS)).toBeGreaterThan(VM_LEASE_TTL_MS - VM_STEP_AFTER_MS);
    expect(Math.min(...VM_CLOCK_STEPS)).toBeLessThan(0);
  });
});

/** A guest of the test: one program of Node for each command. Its writers acknowledge ten writes, and its servers have eight. */
const GUEST = `
const [command, input] = process.argv.slice(1);
const ids = ${JSON.stringify(VM_SUBJECTS.map((each) => each.id))};
if (command === "write") {
  console.log("ready");
  for (let seq = 0; seq < 10; seq++) for (const id of ids) console.log("ack " + id + " " + seq);
  setInterval(() => {}, 1000);
} else if (command === "read") console.log(JSON.stringify(ids.map((subject) => ({ subject, seqs: [0, 1, 2, 3, 4, 5, 6, 7], repaired: false, error: null }))));
else if (command === "step") console.log(JSON.stringify({ stepMs: Number(input), measuredMs: Number(input), leases: [] }));
else if (command === process.env.BROKEN) process.exit(3);
else console.log("null");
`;
const PLAN: VmFaultPlan = { powerOffs: 1, fsyncFails: 1, clockRounds: 1, writeMs: 300, failMs: 300 };

describe("the order of the faults in a guest", () => {
  const hostOf = (log: string[], broken = "none"): VmFaultHost => ({
    command: (words) => {
      log.push(words.join(" "));
      return ["env", `BROKEN=${broken}`, process.execPath, "-e", GUEST, "--", ...words];
    },
    boot: () => {
      log.push("boot");
      return Promise.resolve({ format: VM_BOOT_FORMAT, ms: 7_000, kernel: "6.18.60" });
    },
    cut: () => {
      log.push("cut");
      return Promise.resolve();
    },
  });

  it("steps the clock, fails the device and then cuts the power, and reads each server after its fault", async () => {
    const log: string[] = [];
    const faults = await runVmFaults(hostOf(log), PLAN);
    expect(log).toEqual(["leases", ...VM_CLOCK_STEPS.map((step) => `step ${step}`), "device", "up device", "write", "fail", "heal", "read", "up disk", "write", "cut", "boot", "read"]);
    expect(faults).toMatchObject({ format: VM_FAULTS_FORMAT, error: null, clockSteps: VM_CLOCK_STEPS.map((stepMs) => ({ index: 0, stepMs })) });
    for (const run of [...faults.fsyncFails, ...faults.powerOffs]) {
      expect(run.losses.map((loss) => [loss.subject, loss.acked, loss.lost, loss.tail])).toEqual(VM_SUBJECTS.map(({ id }) => [id, 10, 2, true]));
    }
  }, 30_000);

  it("keeps the other faults when one fault fails, and names the failure", async () => {
    const faults = await runVmFaults(hostOf([], "device"), PLAN);
    expect(faults.error).toBe("failed fsync: the command device of the guest gave status 3");
    expect(faults.fsyncFails).toEqual([]);
    expect(faults.powerOffs).toHaveLength(1);
    expect(faults.clockSteps).toHaveLength(VM_CLOCK_STEPS.length);
  }, 30_000);
});

describe("the cut of the power", () => {
  let child: ChildProcess | undefined;
  let folder: string | undefined;
  afterEach(() => {
    child?.kill("SIGKILL");
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  });

  it("ends a process that refuses SIGTERM, and removes its process file", async () => {
    folder = mkdtempSync(join(tmpdir(), "vm-cut-"));
    child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); console.log('up'); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((resolve) => child!.stdout!.once("data", resolve));
    const file = join(folder, NODE0.pid);
    writeFileSync(file, `${child.pid}\n`);
    await cutPower(folder);
    expect(isAlive(child.pid!)).toBe(false);
    expect(() => readFileSync(file)).toThrow();
    await expect(cutPower(folder)).resolves.toBeUndefined();
  });
});
