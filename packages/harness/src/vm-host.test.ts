import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GROUP_NODES, HOST_NODES, STORE_SOCKET, VM_BOOT_FORMAT, qemuArgs, storeArgs } from "./vm.ts";
import { switchSocket, type VmPortFault, type VmPortMove } from "./vm-switch.ts";
import { VM_HOST_FORMAT, VM_NIC_MACS, VM_NIC_PHASES, VM_SERVICE_SUBJECTS, VM_SHARED_SUBJECT, linkOf, linkTimes, runVmHost, vmNicsOf, type VmHostPlan, type VmHostRig } from "./vm-host.ts";

const after = (args: readonly string[], word: string): readonly string[] => args.filter((_, index) => args[index - 1] === word);

describe("the link of a new function", () => {
  const looks = (...states: readonly ("none" | "down" | "up")[]) => states.map((state, index) => ({ at: index * 10, state }));

  it("gives the time as the primary device with no link, and the time of the link", () => {
    expect(linkTimes(looks("none", "down", "down", "down", "up", "up"))).toEqual({ noLinkMs: 30, upAt: 40 });
    expect(linkTimes(looks("up", "up"))).toEqual({ noLinkMs: 0, upAt: 0 });
  });

  it("keeps the longest time when the function binds again, and the last link", () => {
    expect(linkTimes(looks("down", "down", "down", "none", "down", "up", "down", "up"))).toEqual({ noLinkMs: 30, upAt: 70 });
  });

  it("gives no time of a link that is not there at the end", () => {
    expect(linkTimes(looks("down", "up", "none"))).toEqual({ noLinkMs: 10, upAt: null });
    expect(linkTimes(looks("none", "down"))).toEqual({ noLinkMs: 0, upAt: null });
    expect(linkTimes([])).toEqual({ noLinkMs: 0, upAt: null });
  });

  it("measures the pause from the link on, and gives a record also with no link at the end", () => {
    const echoes = [5, 45, 60].map((at, seq) => ({ seq, at }));
    // the pause of 40 ms before the link is not in the time after it
    expect(linkOf(looks("down", "down", "down", "down", "up"), echoes, 70)).toEqual({ noLinkMs: 40, afterMs: 15 });
    expect(linkOf(looks("down", "up", "none"), echoes, 70)).toEqual({ noLinkMs: 10, afterMs: null });
  });
});

describe("the guests of the parts of a host", () => {
  it("have their own files, ports and MAC addresses, also next to the guests of a group", () => {
    const nodes = [...Object.values(HOST_NODES), ...Object.values(GROUP_NODES)];
    for (const key of ["name", "drive", "console", "pid", "sshPort"] as const) expect(new Set(nodes.map((node) => node[key])).size).toBe(nodes.length);
    const links = nodes.flatMap((node) => (node.link === undefined ? [] : [node.link]));
    expect(new Set(links.map((link) => link.mac)).size).toBe(links.length);
    expect(HOST_NODES.base.link).toMatchObject({ mode: "listen", port: HOST_NODES.fault.link!.port });
    expect(HOST_NODES.base.link!.port).not.toBe(GROUP_NODES.base.link!.port);
  });

  it("give the card a slot of PCI Express, and give its standby the MAC address of the function", () => {
    const args = qemuArgs("/vm", 2, HOST_NODES.nic);
    // SR-IOV is a capability of PCI Express: the default machine of QEMU has no such bus
    expect(after(args, "-machine")).toEqual(["q35"]);
    expect(after(args, "-append")[0]).toMatch(/ pci=realloc$/);
    const devices = after(args, "-device");
    // the network of ssh is the first device, and the root port comes before its card
    expect(devices[0]).toBe("virtio-net-pci,netdev=net0");
    expect(devices[1]).toBe("pcie-root-port,id=slot1,chassis=1,slot=1");
    expect(devices[2]).toBe(`igb,bus=slot1,netdev=port-card,mac=${VM_NIC_MACS.card}`);
    expect(devices[3]).toContain(`mac=${VM_NIC_MACS.failover},failover=on`);
    expect(new Set(Object.values(VM_NIC_MACS)).size).toBe(3);
    // each port of the switch has a device and a socket of its own
    const ports = after(args, "-netdev").filter((text) => text.startsWith("stream,"));
    expect(ports).toEqual(HOST_NODES.nic.ports!.map((port) => `stream,id=port-${port},server=off,addr.type=unix,addr.path=${switchSocket("/vm", port)}`));
    expect(ports.map((text) => /id=([^,]+)/.exec(text)![1])).toEqual(devices.slice(2).map((text) => /netdev=([^,]+)/.exec(text)![1]));
  });

  it("share one store as their second disk, with no cache that a power-off can lose", () => {
    const store = `file=nbd+unix:///?socket=${join("/vm", STORE_SOCKET)},if=virtio,format=raw,cache=none`;
    for (const node of [HOST_NODES.base, HOST_NODES.fault]) {
      expect(after(qemuArgs("/vm", 2, node), "-drive")).toEqual([`file=${join("/vm", node.drive)},if=virtio,format=qcow2,cache=none`, store]);
    }
    const args = storeArgs("/vm");
    expect(after(args, "-k")).toEqual([join("/vm", STORE_SOCKET)]);
    // the store stays after a guest ends, and it takes the two guests at one time
    expect(args).toContain("-t");
    expect(after(args, "-e")).toEqual(["2"]);
    expect(args).toContain("--cache=none");
  });
});

describe("the NICs of the guest with the card", () => {
  // these are the facts of sysfs in a guest on the kernel of the tier
  const FACTS = [
    ["docker0", "32:ab:81:29:f5:ba", null, null],
    ["eth0", "52:54:00:12:34:56", "virtio_net", null],
    ["eth1", VM_NIC_MACS.failover, "virtio_net", null],
    ["eth2", VM_NIC_MACS.failover, "virtio_net", "eth1"],
    ["eth4", VM_NIC_MACS.card, "igb", null],
  ].map(([name, address, driver, master]) => ({ name: name!, address: address!, driver: driver!, master: master! }));

  it("are the card, the standby and their failover device, which has the driver and the address of the standby", () => {
    expect(vmNicsOf(FACTS)).toEqual({ card: "eth4", standby: "eth2", failover: "eth1" });
    // the function has the same address and the same master, and its driver is not the driver of the standby
    const primary = { name: "eth5", address: VM_NIC_MACS.failover, driver: "igbvf", master: "eth1" };
    expect(vmNicsOf([primary, ...FACTS])).toEqual({ card: "eth4", standby: "eth2", failover: "eth1" });
  });

  it("name each NIC when one of them is absent", () => {
    expect(() => vmNicsOf(FACTS.filter((nic) => nic.name !== "eth2"))).toThrow(/eth1 52:54:00:00:03:01 virtio_net null; eth4/);
    expect(() => vmNicsOf(FACTS.filter((nic) => nic.name !== "eth4"))).toThrow("the guest does not have the card");
  });
});

/** Three guests of the test: one program of Node for each command. `base` reads eight of the ten writes of the service. */
const GUEST = `
const [guest, command, ...more] = process.argv.slice(1);
const service = ${JSON.stringify(VM_SERVICE_SUBJECTS)};
const members = [${JSON.stringify(VM_SHARED_SUBJECT)}];
if (process.env.BROKEN.split(",").includes(command)) process.exit(3);
const presents = (ids, count) => ids.map((subject) => ({ subject, seqs: Array.from({ length: count }, (_, seq) => seq), repaired: false, error: null }));
if (command === "write") {
  if (process.env.PIDS) require("node:fs").appendFileSync(process.env.PIDS, process.pid + "\\n");
  console.log("ready");
  for (let seq = 0; seq < 10; seq++) for (const id of more[0] === "service" ? service : members) console.log("ack " + id + " " + seq);
  setInterval(() => {}, 1000);
} else if (command === "read-service") console.log(JSON.stringify(presents(service, 8)));
else if (command === "read-members") console.log(JSON.stringify(presents(members, 10)));
else if (command === "nic-round") console.log(JSON.stringify({ phases: ${JSON.stringify(VM_NIC_PHASES)}.map((name) => ({ name, sent: 5, primaryTx: 5, standbyTx: 0 })), gapsMs: { control: 1, gone: 2, back: 3 }, stream: { sent: 4, echoed: 4, error: null } }));
else if (command === "take") console.log(JSON.stringify(["redis-no"]));
else console.log("null");
`;
const PLAN: VmHostPlan = { nicRounds: 2, takeovers: 1, storeStops: 1, majorityCuts: 1, writeMs: 200, groupMs: 200, stopMs: 200 };

const STORE_START = ["store open", "base boot", "base net", "fault boot", "fault net"];
const NIC = ["nic boot", "nic nic-up", "nic nic-round", "nic nic-round", "nic cut"];
const STOP = ["base write members", "store held", "store free", "base read-members"];
const MAJORITY = ["base write members", "fault cut", "fault boot", "fault net", "fault members-again", "base read-members"];
const TAKE = ["fault serve", "fault write service", "fault cut", "base take", "base read-service", "base release", "fault boot", "fault net"];
/** The two sides of a group start at the same time, thus the log can have them in each sequence. */
const withoutStarts = (log: readonly string[]): readonly string[] => log.filter((line) => !/ members (store|majority)-/.test(line));

describe("the order of the parts of a host", () => {
  const moveAt = (at: number): VmPortMove => ({ mac: VM_NIC_MACS.failover, from: "card", to: "standby", at });
  const faultAt = (at: number): VmPortFault => ({ port: "card", why: "a full queue", frames: 3, at });
  const rigOf = (log: string[], broken = "none", storeFault?: string, pids = ""): VmHostRig => ({
    command: (guest, words) => {
      log.push([guest, ...words].join(" "));
      return ["env", `BROKEN=${broken}`, `PIDS=${pids}`, process.execPath, "-e", GUEST, "--", guest, ...words];
    },
    boot: (guest) => {
      log.push(`${guest} boot`);
      return Promise.resolve({ format: VM_BOOT_FORMAT, ms: 7_000, kernel: "6.18.60" });
    },
    cut: (guest) => {
      log.push(`${guest} cut`);
      return Promise.resolve();
    },
    openStore: () => {
      log.push("store open");
      return storeFault === undefined ? Promise.resolve() : Promise.reject(new Error(storeFault));
    },
    holdStore: (held) => void log.push(held ? "store held" : "store free"),
    // the first command and each round of the test move the address one time
    moves: () => log.filter((line) => /^nic nic-(up|round)/.test(line)).map((_, at) => moveAt(at)),
    faults: () => log.filter((line) => /^nic nic-(up|round)/.test(line)).map((_, at) => faultAt(at)),
  });

  it("tests the card alone, then the store, the majority and the failover of the host", async () => {
    const log: string[] = [];
    const host = await runVmHost(rigOf(log), PLAN);
    expect(withoutStarts(log)).toEqual([...NIC, ...STORE_START, ...STOP, ...MAJORITY, ...TAKE]);
    // each group has its own token on its two sides, thus a member of the last group cannot join the next one
    expect(log.filter((line) => / members (store|majority)-/.test(line)).sort()).toEqual(["base members majority-0", "base members store-0", "fault members majority-0", "fault members store-0"]);
    expect(host).toMatchObject({ format: VM_HOST_FORMAT, error: null });
    expect(host.nics.map((run) => [run.index, run.gapsMs.gone, run.stream.echoed])).toEqual([[0, 2, 4], [1, 2, 4]]);
    // each round holds its own moves, with no move of an earlier round or of the start
    expect(host.nics.map((run) => run.moves)).toEqual([[moveAt(1)], [moveAt(2)]]);
    // a fault of the switch before the first round is in the first round, thus no fault is lost
    expect(host.nics.map((run) => run.faults)).toEqual([[faultAt(0), faultAt(1)], [faultAt(2)]]);
    const [take] = host.takeovers;
    // the base reads the writes that the fault acknowledged, and two are not there
    expect(take!.losses.map((loss) => [loss.subject, loss.acked, loss.lost, loss.tail])).toEqual(VM_SERVICE_SUBJECTS.map((id) => [id, 10, 2, true]));
    // the start of the servers in the base repaired one log, and the read after it has no such mark
    expect(take!.losses.filter((loss) => loss.repaired).map((loss) => loss.subject)).toEqual(["redis-no"]);
    expect(host.shared.map((run) => [run.kind, run.loss.subject, run.loss.acked, run.loss.lost])).toEqual([["store", VM_SHARED_SUBJECT, 10, 0], ["majority", VM_SHARED_SUBJECT, 10, 0]]);
    for (const run of host.shared) {
      expect(run.faultMs).toBeGreaterThanOrEqual(PLAN.stopMs - 5);
      // the writers of the test stop at once, thus the stall holds the fault and the time after it
      expect(run.stallMs).toBeGreaterThanOrEqual(run.faultMs + PLAN.groupMs - 10);
      expect(run.ackedAfter).toBe(0);
    }
  }, 60_000);

  it("keeps the parts of the store when the card fails, and names the failure", async () => {
    const log: string[] = [];
    const host = await runVmHost(rigOf(log, "nic-up"), PLAN);
    expect(host.error).toBe("failover of the NIC: the command nic-up of the guest gave status 3");
    expect(host.nics).toEqual([]);
    // the guest with the card ends also after its failure: the next guests need its memory
    expect(log.slice(0, 4)).toEqual(["nic boot", "nic nic-up", "nic cut", "store open"]);
    expect([host.shared.length, host.takeovers.length]).toEqual([2, 1]);
  }, 60_000);

  it("names each part that failed, and operates the next one", async () => {
    const log: string[] = [];
    const pids = join(mkdtempSync(join(tmpdir(), "vm-host-")), "pids");
    const host = await runVmHost(rigOf(log, "members-again,read-service", undefined, pids), PLAN);
    // the writers of each part ended, also those of the parts that failed: a writer that stays holds the arm open
    const writers = readFileSync(pids, "utf8").trim().split("\n").map(Number);
    expect(writers).toHaveLength(3);
    for (const pid of writers) expect(() => process.kill(pid, 0)).toThrow("ESRCH");
    expect(host.error).toBe("power-off of the majority: the command members-again of the guest gave status 3, failover of the host: the command read-service of the guest gave status 3");
    expect(host.shared.map((run) => run.kind)).toEqual(["store"]);
    expect(host.takeovers).toEqual([]);
  }, 60_000);

  it("applies no fault when the store does not start", async () => {
    const log: string[] = [];
    const host = await runVmHost(rigOf(log, "none", "the store did not start: it made no socket"), PLAN);
    expect(host.error).toBe("boot of the guests on the store: the store did not start: it made no socket");
    expect(log).toEqual([...NIC, "store open"]);
    expect(host.nics).toHaveLength(2);
  }, 60_000);
});
