import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { K3S_FORMAT, K3S_WORKLOAD, k3sUnit, k3sUrl, type K3sPin, type K3sPowerOff, type K3sRecord } from "./k3s.ts";
import { K3S_TIER_FAULTS, k3sArmProblems, type K3sCase } from "./k3s-tier.ts";

/**
 * The gate of the k3s rung, opt-in: `HARNESS_K3S=1`. It needs KVM and QEMU, thus only the workflow `k3s.yml` starts it,
 * after its arm. `HARNESS_K3S_RECORDS` names the folder of the record `k3s.json`.
 */
const RUN = process.env["HARNESS_K3S"] === "1";
const RECORDS = process.env["HARNESS_K3S_RECORDS"] ?? "";

const readPin = <T>(file: string): T => JSON.parse(readFileSync(fileURLToPath(new URL(`../vm/${file}`, import.meta.url)), "utf8")) as T;
/** The pinned kernel of the guests: one file pins it for the workflows of the VM tier and for this gate. */
const KERNEL = readPin<{ readonly version: string }>("linux.json").version;
const PIN = readPin<K3sPin>("k3s.json");

/** The self-test as data. Each bound has its reason. */
const SELF_TEST: readonly K3sCase[] = [
  {
    kind: "control",
    name: "the control: the pinned kernel and k3s, each boot in 30 s or less, the two nodes Ready in 300 s or less, and a hold of 70 s",
    kernel: KERNEL,
    k3s: PIN.version,
    // The guest of the VM tier boots to Docker in 7 s. 30 s is the bound of the gate of that tier.
    bootMaxMs: 30_000,
    // The server starts, the agent joins, and each node pulls the pause image. 300 s is the limit of a settle of the kind lab.
    readyMaxMs: 300_000,
    // The hold of the lost zone of S6 is 70 s, longer than the latest predicted loss (55.355 s). A false loss shows in it.
    holdMinMs: 70_000,
  },
  {
    kind: "loss",
    name: "a power-off: the Ready condition of the agent goes to Unknown in 39.6 s to 56.0 s",
    fault: "node-loss",
    // The arm operates 5 power-offs. Four counted runs permit one void run.
    runsMin: 4,
    // S6 predicts 39.6 s to 55.355 s from a lost node to a removal: a grace of 50 s, a monitor period of 5 s and a lease
    // renewal of 10 s. A poll of 250 ms reads the condition, thus 56.0 s keeps a margin over the latest prediction.
    unknown: [39.6, 56.0],
  },
  {
    kind: "return",
    name: "the return: the pod on the agent has a new sandbox or a higher restart count",
    fault: "node-loss",
    runsMin: 4,
  },
];

const SANDBOX = "6f1c0d9a2b3e4f5061728394a5b6c7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e";
const NEW_SANDBOX = "0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e1f0a9b";
const POD = { uid: "3c5e7a90-1b2d-4f6e-8a0c-2e4f6a8c0e2a", restarts: 0, container: "containerd://4d1e", sandbox: SANDBOX };
const T = 1_796_000_000_000;

/** A power-off as the arm gives it: Unknown 47.3 s after the SIGKILL, and a new sandbox after the return. */
const realRun = (index: number): K3sPowerOff => ({
  index,
  void: null,
  killedAt: T + index * 200_000,
  lastReadyAt: T + index * 200_000 + 46_900,
  unknownAt: T + index * 200_000 + 47_300,
  transition: "2026-12-02T12:00:47Z",
  bootMs: 7_100,
  readyAt: T + index * 200_000 + 79_000,
  before: POD,
  after: { ...POD, restarts: 1, container: "containerd://9a7b", sandbox: NEW_SANDBOX },
});

/** A power-off that did nothing: the agent stays Ready, and its pod keeps its sandbox. */
const noOpRun = (index: number): K3sPowerOff => ({ ...realRun(index), unknownAt: null, transition: null, after: POD });

const k3sRecordFixture = (run: (index: number) => K3sPowerOff = realRun, count = 5): K3sRecord => ({
  format: K3S_FORMAT,
  k3s: PIN.version,
  kubernetes: "v1.37.2+k3s1",
  boots: [
    { node: "server", ms: 7_200, kernel: KERNEL },
    { node: "agent", ms: 7_400, kernel: KERNEL },
  ],
  readyMs: 48_000,
  hold: { ms: 70_400, polls: 66, changes: 0 },
  runs: Array.from({ length: count }, (_, index) => run(index)),
  error: null,
});

const [CONTROL, LOSS, RETURN] = SELF_TEST as readonly [K3sCase, K3sCase, K3sCase];

describe("the gate of the k3s rung", () => {
  it("takes the record of an arm that the guests give", () => {
    expect(k3sArmProblems(k3sRecordFixture(), SELF_TEST)).toEqual([]);
  });

  // A power-off that does nothing must fail the gate: each fault case has a result that only a lost node gives.
  it("refuses a power-off that does nothing, in each fault case", () => {
    const record = k3sRecordFixture(noOpRun);
    expect(k3sArmProblems(record, [CONTROL])).toEqual([]);
    expect(k3sArmProblems(record, [LOSS])).toContain(`${LOSS.name}: the power-off 0 gave no Ready condition Unknown`);
    expect(k3sArmProblems(record, [RETURN])).toContain(`${RETURN.name}: the power-off 0: the pod kept its sandbox ${SANDBOX.slice(0, 12)} and its restart count 0`);
  });

  it("refuses a void arm: no record, a record of another format, or no counted power-off", () => {
    expect(k3sArmProblems(null, SELF_TEST)).toEqual(SELF_TEST.map((each) => `${each.name}: the arm has no record`));
    const other = { ...k3sRecordFixture(), format: "harness-vm-boot/1" } as unknown as K3sRecord;
    expect(k3sArmProblems(other, SELF_TEST)).toHaveLength(SELF_TEST.length);
    const voided = k3sRecordFixture((index) => ({ ...realRun(index), void: "the agent was not Ready", killedAt: null, unknownAt: null, after: null }));
    expect(k3sArmProblems(voided, [LOSS, RETURN])).toEqual([
      `${LOSS.name}: the arm has 0 power-offs that are not void, not 4 or more`,
      `${RETURN.name}: the arm has 0 power-offs that are not void, not 4 or more`,
    ]);
    const empty: K3sRecord = { ...k3sRecordFixture(realRun, 0), boots: [], readyMs: null, hold: null, error: "the guest server gave no ssh in 180 s" };
    expect(k3sArmProblems(empty, [CONTROL])).toEqual([
      `${CONTROL.name}: the arm stopped: the guest server gave no ssh in 180 s`,
      `${CONTROL.name}: the record has no boot of the server`,
      `${CONTROL.name}: the record has no boot of the agent`,
      `${CONTROL.name}: the two nodes were not Ready`,
      `${CONTROL.name}: the record has no hold`,
    ]);
  });

  it("refuses another kernel, another k3s, a slow boot, a slow join and a change in the hold", () => {
    const record: K3sRecord = {
      ...k3sRecordFixture(),
      k3s: "v1.36.6+k3s1",
      boots: [
        { node: "server", ms: 31_000, kernel: KERNEL },
        { node: "agent", ms: 7_000, kernel: "7.0.0-1014-aws" },
      ],
      readyMs: 301_000,
      hold: { ms: 69_000, polls: 64, changes: 2 },
    };
    expect(k3sArmProblems(record, [CONTROL])).toEqual([
      `${CONTROL.name}: the arm operated k3s v1.36.6+k3s1, not the pinned release ${PIN.version}`,
      `${CONTROL.name}: the boot of the server took 31000 ms, not 30000 ms or less`,
      `${CONTROL.name}: the agent booted the kernel 7.0.0-1014-aws, not the pinned kernel ${KERNEL}`,
      `${CONTROL.name}: the two nodes were Ready in 301000 ms, not 300000 ms or less`,
      `${CONTROL.name}: the hold lasted 69000 ms, not 70000 ms or more`,
      `${CONTROL.name}: the Ready condition of a node changed in 2 of 64 polls of the hold`,
    ]);
  });

  it("refuses a loss out of its range, too few counted runs and an agent that did not come back", () => {
    const early = k3sRecordFixture((index) => (index === 2 ? { ...realRun(index), unknownAt: realRun(index).killedAt! + 20_000 } : realRun(index)));
    expect(k3sArmProblems(early, [LOSS])).toEqual([`${LOSS.name}: the power-off 2 gave Unknown after 20 s, not 39.6 s to 56 s`]);
    const few = k3sRecordFixture(realRun, 3);
    expect(k3sArmProblems(few, [LOSS])).toEqual([`${LOSS.name}: the arm has 3 power-offs that are not void, not 4 or more`]);
    const gone = k3sRecordFixture((index) => (index === 1 ? { ...realRun(index), readyAt: null, after: null } : realRun(index)));
    expect(k3sArmProblems(gone, [RETURN])).toEqual([`${RETURN.name}: the power-off 1: the agent was not Ready again`, `${RETURN.name}: the power-off 1 has no pod after the return`]);
  });

  it("takes a higher restart count with the same sandbox as a restart", () => {
    const restarted = k3sRecordFixture((index) => ({ ...realRun(index), after: { ...POD, restarts: 1 } }));
    expect(k3sArmProblems(restarted, [RETURN])).toEqual([]);
  });

  // The rig map of rigor names a fault with the words of its dimensions: `node-loss` on the layer `process`, in the
  // environment `vm`. The rig `systems.k3s` of `docs/rigs.json` thus names each kind of the gate.
  it("the rig systems.k3s of docs/rigs.json names each kind of the gate", () => {
    const text = readFileSync(fileURLToPath(new URL("../../../docs/rigs.json", import.meta.url)), "utf8");
    type Rig = { readonly id: string; readonly path?: string; readonly runs?: readonly string[]; readonly gated: boolean; readonly state: string; readonly cells: readonly Readonly<Record<string, readonly string[]>>[] };
    const rig = (JSON.parse(text) as { readonly rigs: readonly Rig[] }).rigs.find((each) => each.id === "systems.k3s");
    expect(rig).toMatchObject({ state: "built", gated: true, path: "packages/harness/src/k3s-tier.ts", runs: ["ci:k3s.yml"] });
    expect([...new Set((rig?.cells ?? []).flatMap((cell) => cell["fault"] ?? []))].sort()).toEqual([...K3S_TIER_FAULTS].sort());
    expect([...new Set((rig?.cells ?? []).flatMap((cell) => cell["env"] ?? []))]).toEqual(["vm"]);
    expect([...new Set((rig?.cells ?? []).flatMap((cell) => cell["layer"] ?? []))]).toEqual(["process"]);
  });

  // The cells of SYS-86 compare k3s with kind on one minor of Kubernetes: the newest node image of the kind package.
  it("pins k3s on the Kubernetes minor of the newest node image of kind", () => {
    const scenario = readFileSync(fileURLToPath(new URL("../../kind/src/scenario.ts", import.meta.url)), "utf8");
    const minors = [...scenario.matchAll(/^\s*"(\d+)\.(\d+)": \{$/gm)].map((match) => [Number(match[1]), Number(match[2])] as const);
    expect(minors.length).toBeGreaterThan(0);
    const [major, minor] = minors.reduce((best, each) => (each[0] > best[0] || (each[0] === best[0] && each[1] > best[1]) ? each : best));
    expect(PIN.version).toMatch(new RegExp(`^v${major}\\.${minor}\\.\\d+\\+k3s\\d+$`));
    expect(PIN.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(k3sUrl(PIN.version)).toBe(`https://github.com/k3s-io/k3s/releases/download/${PIN.version.replace("+", "%2B")}/k3s`);
  });

  it("gives each node its address on the link, and puts the workload only on the agent", () => {
    const server = k3sUnit("server", "token");
    const agent = k3sUnit("agent", "token");
    expect(server).toContain("ExecStart=/usr/local/bin/k3s server --node-name server --node-ip 192.168.100.1 --flannel-iface eth1");
    expect(server).toContain("ExecStartPre=-/usr/sbin/ip address add 192.168.100.1/24 dev eth1");
    expect(agent).toContain("ExecStart=/usr/local/bin/k3s agent --server https://192.168.100.1:6443 --node-name agent --node-ip 192.168.100.2");
    expect(agent).toContain("Environment=K3S_TOKEN=token");
    expect(JSON.stringify(K3S_WORKLOAD)).toContain('"nodeSelector":{"kubernetes.io/hostname":"agent"}');
  });
});

describe.skipIf(!RUN)("the gate of the k3s rung on the record of the arm (HARNESS_K3S=1)", () => {
  const file = join(RECORDS, "k3s.json");
  const record = RECORDS !== "" && existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as K3sRecord) : null;

  it("has the folder of the records", () => {
    expect(RECORDS, "HARNESS_K3S_RECORDS names no folder").not.toBe("");
  });

  const at = (from: number | null, to: number | null): string => (from === null || to === null ? "none" : `${(to - from) / 1000} s`);

  for (const each of SELF_TEST) {
    it(each.name, () => {
      // the log of the job keeps the measured values of each case
      if (record === null) console.log(`${each.name}: no record`);
      else if (each.kind === "control") {
        const boots = record.boots.map((boot) => `${boot.node} ${boot.ms} ms on ${boot.kernel}`).join(", ");
        console.log(`${each.name}: k3s ${record.k3s}, Kubernetes ${String(record.kubernetes)}, boots ${boots}, Ready in ${String(record.readyMs)} ms, hold ${JSON.stringify(record.hold)}, error ${String(record.error)}`);
      } else if (each.kind === "loss") {
        console.log(`${each.name}: ${record.runs.map((run) => run.void ?? `${at(run.killedAt, run.unknownAt)} (last Ready ${at(run.killedAt, run.lastReadyAt)})`).join(", ")}`);
      } else {
        const pods = record.runs.map((run) => run.void ?? `Ready ${at(run.killedAt, run.readyAt)}, boot ${String(run.bootMs)} ms, sandbox ${String(run.before?.sandbox.slice(0, 12))} to ${String(run.after?.sandbox.slice(0, 12))}, restarts ${String(run.before?.restarts)} to ${String(run.after?.restarts)}`);
        console.log(`${each.name}: ${pods.join("; ")}`);
      }
      expect(k3sArmProblems(record, [each])).toEqual([]);
    });
  }
});
