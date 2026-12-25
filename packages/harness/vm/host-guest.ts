import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { readFile, readdir, readlink, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { basename } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { VM_SUBJECTS, type VmAck, type VmPresent, type VmSubject } from "../src/vm-faults.ts";
import { VM_GROUP_ADDRESS, stallOf, type VmMember } from "../src/vm-group.ts";
import { VM_NIC_MACS, VM_SERVICE_SUBJECTS, VM_SHARED_SUBJECT, VM_VOLUMES, linkOf, type VmLinkLook, type VmNicPhase, type VmNicPhaseName, type VmNicRun, type VmVolume, vmNicsOf } from "../src/vm-host.ts";
import { HOST, IMAGES, READY_MS, etcdKeys, etcdPut, line, mapperNode, must, pull, readAgain, redisClient, removeBoxes, reply, retry, run, start, startAgain } from "./guest-kit.ts";

/**
 * This program is the side of `src/vm-host.ts` in the guests. Its first word is the guest that it operates in: `nic`,
 * `base` or `fault`. It operates as root in the guest only. Node starts it with no build. Each command writes one line
 * of JSON as its last line, and `write` writes one line for each acknowledged write.
 *
 * | Command | Effect |
 * | --- | --- |
 * | `nic-up` | It gives the NICs their networks, starts the echo in the network of the peer, and makes the virtual function |
 * | `nic-round` | It removes the virtual function under traffic, makes it again, and gives the measures |
 * | `echo` | It returns each packet and each line, until the end of the guest |
 * | `net` | It gives the second NIC its address, after each boot |
 * | `serve` | It makes the volume of the service, and starts the servers on it |
 * | `take` | It mounts that volume with its files, starts the servers, and gives the servers whose log it repaired. Each one has an acknowledged write |
 * | `read-service`, `release` | They read what the servers have, and give the volume back |
 * | `members <token>`, `members-again` | They start the members of etcd on a new volume, or on the volume that they had |
 * | `write service`, `write members` | They write until their output closes |
 * | `read-members` | It reads what the group has |
 */

const STORE = "/dev/vdb";
/** A writer waits for this time after each acknowledged write, in ms. */
const WRITE_GAP_MS = 5;
/** A write to etcd has no reply while its group has no majority. After this time, in ms, the writer goes to the next write. */
const WRITE_LIMIT_MS = 500;
/** The other guest pulls its images at the same time, thus the members see each other in this time or less, in ms. */
const UP_LIMIT_MS = 120_000;

// The NIC.

const NIC_ADDRESS = { host: "192.168.102.1", peer: "192.168.102.2" } as const;
const UDP_PORT = 7007;
const TCP_PORT = 7008;
/** The probe sends one packet in this time, in ms, and one line of the stream in the time after it. */
const PACKET_GAP_MS = 5;
const LINE_GAP_MS = 20;
/** The guest looks at the link of the new function in this time after each look, in ms. */
const LOOK_GAP_MS = 10;
/** Each phase of a round counts its packets for this time, in ms. */
const PHASE_MS = 3_000;
/** A virtual function has its link in this time after its start, in ms. The driver looks for the link each 2 s. */
const LINK_LIMIT_MS = 30_000;
const NET = "/sys/class/net";

const sysfs = (path: string): string => readFileSync(path, "utf8").trim();
const targetOf = (path: string): string | null => (existsSync(path) ? basename(readlinkSync(path)) : null);

/** The NICs of the guest, as sysfs shows them at this time. */
interface Nics {
  readonly card: string;
  readonly standby: string;
  readonly failover: string;
  /** The virtual function: its address on the PCI bus and its NIC, or null when the guest has none. */
  readonly primary: { readonly bus: string; readonly name: string } | null;
}

const nicsOf = (): Nics => {
  const all = readdirSync(NET).filter((name) => existsSync(`${NET}/${name}/address`));
  const { card, standby, failover } = vmNicsOf(all.map((name) => ({ name, address: sysfs(`${NET}/${name}/address`), driver: targetOf(`${NET}/${name}/device/driver`), master: targetOf(`${NET}/${name}/master`) })));
  const bus = targetOf(`${NET}/${card}/device/virtfn0`);
  const folder = `/sys/bus/pci/devices/${String(bus)}/net`;
  const name = bus !== null && existsSync(folder) ? readdirSync(folder)[0] : undefined;
  return { card, standby, failover, primary: bus === null || name === undefined ? null : { bus, name } };
};

/** This function makes one virtual function with the address of the standby, and waits until it is the primary device. */
const attach = async (card: string): Promise<void> => {
  const device = `${NET}/${card}/device`;
  // the driver of the function reads its address one time, at its start. Thus the function gets its address before its driver
  await writeFile(`${device}/sriov_drivers_autoprobe`, "0");
  await writeFile(`${device}/sriov_numvfs`, "1");
  await retry(LINK_LIMIT_MS, () => must("ip", "link", "set", card, "vf", "0", "mac", VM_NIC_MACS.failover));
  await writeFile(`${device}/sriov_drivers_autoprobe`, "1");
  // The driver of a card with its link down gives no reply to a function. Then the first bind fails, or the function gets
  // an address of its own and no master. In the two cases the function binds again.
  await retry(LINK_LIMIT_MS, async () => {
    const bus = String(targetOf(`${device}/virtfn0`));
    if (nicsOf().primary === null) await writeFile("/sys/bus/pci/drivers/igbvf/bind", bus);
    const { primary, failover } = nicsOf();
    if (primary === null) throw new Error("the virtual function has no NIC");
    const master = targetOf(`${NET}/${primary.name}/master`);
    if (master === failover) return;
    const address = sysfs(`${NET}/${primary.name}/address`);
    await writeFile("/sys/bus/pci/drivers/igbvf/unbind", bus);
    throw new Error(`the virtual function ${primary.name} with the address ${address} has the master ${String(master)}, not ${failover}`);
  });
  await retry(LINK_LIMIT_MS, () => {
    const { primary } = nicsOf();
    if (primary === null) throw new Error("the virtual function lost its NIC");
    if (sysfs(`${NET}/${primary.name}/carrier`) !== "1") throw new Error(`the virtual function ${primary.name} has no link`);
  });
};

/** This function opens one connection to the peer and closes it. */
const reach = (): Promise<void> =>
  new Promise((resolve, reject) => {
    const socket = connect({ host: NIC_ADDRESS.peer, port: TCP_PORT, timeout: 2_000 });
    socket.once("connect", () => {
      socket.destroy();
      resolve();
    });
    socket.once("timeout", () => socket.destroy(new Error("the peer gave no reply in 2 s")));
    socket.once("error", reject);
  });

const nicUp = async (): Promise<void> => {
  const peer = readdirSync(NET).find((name) => existsSync(`${NET}/${name}/address`) && sysfs(`${NET}/${name}/address`) === VM_NIC_MACS.peer);
  if (peer === undefined) throw new Error("the guest has no NIC of the peer");
  must("ip", "netns", "add", "peer");
  must("ip", "link", "set", peer, "netns", "peer");
  must("ip", "-n", "peer", "address", "add", `${NIC_ADDRESS.peer}/24`, "dev", peer);
  must("ip", "-n", "peer", "link", "set", peer, "up");
  const { card, failover } = nicsOf();
  must("ip", "link", "set", card, "up");
  must("ip", "address", "add", `${NIC_ADDRESS.host}/24`, "dev", failover);
  must("ip", "link", "set", failover, "up");
  spawn("ip", ["netns", "exec", "peer", process.execPath, process.argv[1]!, "nic", "echo"], { detached: true, stdio: "ignore" }).unref();
  // the standby carries the first connection, because the guest has no function at this time
  await retry(READY_MS, reach);
  await attach(card);
};

const echo = async (): Promise<never> => {
  const socket = createSocket("udp4");
  socket.on("message", (message, from) => socket.send(message, from.port, from.address));
  socket.bind(UDP_PORT, NIC_ADDRESS.peer);
  createServer((stream) => {
    stream.on("error", () => stream.destroy());
    stream.pipe(stream);
  }).listen(TCP_PORT, NIC_ADDRESS.peer);
  for (;;) await sleep(60_000);
};

/** The traffic of a round: the packets with their echoes, and the lines of one connection. */
interface Traffic {
  readonly sent: () => number;
  readonly echoes: readonly VmAck[];
  /** This function ends the traffic, and gives the counts of the stream after its last echo. */
  readonly end: () => Promise<VmNicRun["stream"]>;
}

const startTraffic = async (): Promise<Traffic> => {
  const echoes: VmAck[] = [];
  const seen = new Set<number>();
  let seq = 0;
  const socket = createSocket("udp4");
  // the switch sends a frame to the two devices when it does not know the address, and the second echo of one packet does not count
  socket.on("message", (message) => {
    const value = message.readUInt32BE(0);
    if (!seen.has(value)) echoes.push({ seq: value, at: performance.now() });
    seen.add(value);
  });
  socket.on("error", () => {});
  await new Promise<void>((resolve) => socket.bind(0, NIC_ADDRESS.host, resolve));
  let [lines, bytes] = [0, 0];
  let error: string | null = null;
  const stream = connect({ host: NIC_ADDRESS.peer, port: TCP_PORT, noDelay: true });
  stream.on("error", (thrown) => (error = thrown.message));
  stream.on("data", (chunk) => (bytes += chunk.length));
  await new Promise<void>((resolve, reject) => {
    stream.once("connect", resolve);
    stream.once("error", reject);
  });
  stream.on("close", () => (error ??= "the peer closed the connection"));
  const timers = [
    setInterval(() => {
      const message = Buffer.alloc(64);
      message.writeUInt32BE(seq++);
      // a send with no route gives an error, and the packet counts as lost
      socket.send(message, UDP_PORT, NIC_ADDRESS.peer, () => {});
    }, PACKET_GAP_MS),
    setInterval(() => {
      if (error !== null) return;
      lines++;
      stream.write("line\n");
    }, LINE_GAP_MS),
  ];
  return {
    sent: () => seq,
    echoes,
    end: async () => {
      for (const timer of timers) clearInterval(timer);
      const limit = performance.now() + 10_000;
      while (error === null && bytes < lines * 5 && performance.now() < limit) await sleep(20);
      const result = { sent: lines, echoed: Math.floor(bytes / 5), error };
      stream.removeAllListeners("close");
      stream.destroy();
      socket.close();
      return result;
    },
  };
};

/**
 * This function looks at the function of the card one time. Its reads do not stop the probe, because the kernel can hold them.
 * A path that is absent tells that the card has no function with a master. Each other failure tells nothing: it gives null.
 */
const lookAt = async (card: string, failover: string): Promise<VmLinkLook["state"] | null> => {
  try {
    const bus = basename(await readlink(`${NET}/${card}/device/virtfn0`));
    const name = (await readdir(`/sys/bus/pci/devices/${bus}/net`))[0];
    if (name === undefined || basename(await readlink(`${NET}/${name}/master`)) !== failover) return "none";
    // a device that is not up gives an error in the place of its carrier
    return (await readFile(`${NET}/${name}/carrier`, "utf8").catch(() => "0")).trim() === "1" ? "up" : "down";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "none" : null;
  }
};

/** This function looks at the function until the end, and then gives each look. */
const watchLink = ({ card, failover }: Nics): (() => Promise<readonly VmLinkLook[]>) => {
  const looks: VmLinkLook[] = [];
  let on = true;
  const look = async (): Promise<void> => {
    const state = await lookAt(card, failover);
    if (state !== null) looks.push({ at: performance.now(), state });
  };
  const watching = (async () => {
    while (on) {
      await look();
      await sleep(LOOK_GAP_MS);
    }
  })();
  return async () => {
    on = false;
    await watching;
    await look();
    return looks;
  };
};

const packetsOf = (name: string | undefined): number => (name === undefined ? 0 : Number(sysfs(`${NET}/${name}/statistics/tx_packets`)));

const nicRound = async (): Promise<Omit<VmNicRun, "index" | "moves" | "faults">> => {
  const nics = nicsOf();
  const { card, standby } = nics;
  const traffic = await startTraffic();
  const phase = async (name: VmNicPhaseName): Promise<VmNicPhase> => {
    const device = nicsOf().primary?.name;
    const [sent, primaryTx, standbyTx] = [traffic.sent(), packetsOf(device), packetsOf(standby)];
    await sleep(PHASE_MS);
    return { name, sent: traffic.sent() - sent, primaryTx: packetsOf(device) - primaryTx, standbyTx: packetsOf(standby) - standbyTx };
  };
  const startAt = performance.now();
  const primary = await phase("primary");
  const goneAt = performance.now();
  // the write returns after the driver removed the function, and the traffic goes on during it
  await writeFile(`${NET}/${card}/device/sriov_numvfs`, "0");
  const without = await phase("standby");
  const backAt = performance.now();
  const looksOf = watchLink(nics);
  await attach(card);
  const back = await phase("back");
  const endAt = performance.now();
  const { echoes } = traffic;
  // a function with no link at the end is a fault that the gate names: the round keeps its other measures
  const link = linkOf(await looksOf(), echoes, endAt);
  const gapsMs = { control: stallOf(echoes, startAt, goneAt), gone: stallOf(echoes, goneAt, backAt), back: stallOf(echoes, backAt, endAt) };
  return { phases: [primary, without, back], gapsMs, link, stream: await traffic.end() };
};

// The store.

const mountOf = (volume: VmVolume): string => `/mnt/${volume}`;

const closeVolume = async (volume: VmVolume): Promise<void> => {
  if (run("dmsetup", "info", volume).status !== 0) return;
  if (run("mountpoint", "-q", mountOf(volume)).status === 0) await retry(20_000, () => must("umount", mountOf(volume)));
  await retry(20_000, () => must("dmsetup", "remove", "--noudevrules", "--noudevsync", volume));
};

/** This function mounts one volume of the store. A new volume gets an empty file system. */
const openVolume = async (volume: VmVolume, fresh: boolean): Promise<void> => {
  await closeVolume(volume);
  const [startMib, sizeMib] = VM_VOLUMES[volume];
  const sectors = (mib: number): number => mib * 2048;
  must("dmsetup", "create", "--noudevrules", "--noudevsync", volume, "--table", `0 ${sectors(sizeMib)} linear ${STORE} ${sectors(startMib)}`);
  if (fresh) must("mkfs.ext4", "-q", "-F", mapperNode(volume));
  mkdirSync(mountOf(volume), { recursive: true });
  must("mount", mapperNode(volume), mountOf(volume));
};

const filesOf = (volume: VmVolume, name: string): string => {
  const folder = `${mountOf(volume)}/${name}`;
  mkdirSync(folder, { recursive: true });
  return folder;
};

const net = (member: VmMember): void => {
  must("ip", "link", "set", "eth1", "up");
  must("ip", "address", "replace", `${VM_GROUP_ADDRESS[member]}/24`, "dev", "eth1");
};

/** The servers of the service. Each one is a subject of `vm-faults.ts`, with its port and its durability setting. */
const SERVICE: readonly VmSubject[] = VM_SERVICE_SUBJECTS.map((id) => VM_SUBJECTS.find((each) => each.id === id)!);
const serviceBox = ({ id }: VmSubject): string => `service-${id}`;

/** This function gives the write of one key to a server of the service. A write that returns is acknowledged. */
const writerOf = async ({ server, port }: VmSubject): Promise<(key: string) => Promise<unknown>> => {
  if (server === "etcd") return (key) => etcdPut(`http://${HOST}:${port}`, key);
  const client = await redisClient(port);
  return (key) => client.set(key, "1");
};

const keysOf = async ({ server, port }: VmSubject): Promise<readonly number[]> => {
  if (server === "etcd") return (await etcdKeys(`http://${HOST}:${port}`, "write:")).map(Number);
  const client = await redisClient(port);
  const keys = await client.keys("write:*");
  client.disconnect();
  return keys.map((key) => Number(key.slice("write:".length)));
};

/** This function starts the servers on their files, and waits for one write of each. It gives the IDs of the servers whose log it repaired. */
const startService = async (fresh: boolean): Promise<readonly string[]> => {
  await pull([IMAGES.redis, IMAGES.etcd]);
  removeBoxes([...SERVICE.map(serviceBox), ...ETCD.map(({ name }) => memberBox(name))]);
  await openVolume("service", fresh);
  for (const subject of SERVICE) start(serviceBox(subject), IMAGES[subject.server], ["-v", `${filesOf("service", subject.id)}:/data`], subject.args);
  const started = await Promise.all(
    SERVICE.map(async (subject) => ({ id: subject.id, ...(await startAgain({ id: subject.id, server: subject.server, box: serviceBox(subject) }, async () => (await writerOf(subject))(fresh ? "first" : "after"))) })),
  );
  const failed = started.filter((each) => each.error !== null);
  if (failed.length > 0) throw new Error(failed.map((each) => `${each.id} did not start: ${String(each.error)}`).join("; "));
  return started.filter((each) => each.repaired).map((each) => each.id);
};

const release = async (): Promise<void> => {
  removeBoxes(SERVICE.map(serviceBox));
  await closeVolume("service");
};

/** One member of etcd: its name, its guest and its client port. Its peer port is the port after it. The guest `fault` has the majority. */
const ETCD: readonly { readonly name: string; readonly member: VmMember; readonly port: number }[] = [
  { name: "a", member: "fault", port: 2381 },
  { name: "b", member: "fault", port: 2383 },
  { name: "c", member: "base", port: 2381 },
];
const memberBox = (name: string): string => `members-${name}`;
const clientUrl = ({ member, port }: (typeof ETCD)[number]): string => `http://${VM_GROUP_ADDRESS[member]}:${port}`;
const peerUrl = ({ member, port }: (typeof ETCD)[number]): string => `http://${VM_GROUP_ADDRESS[member]}:${port + 1}`;
/** The writer is in the guest `base`, and it uses the member of that guest. */
const NEAR = clientUrl(ETCD[2]!);

const mine = (member: VmMember): readonly (typeof ETCD)[number][] => ETCD.filter((each) => each.member === member);
/** A linearizable read of each member passes only with a majority of the group. */
const grouped = async (member: VmMember): Promise<void> => {
  await Promise.all(mine(member).map((each) => retry(UP_LIMIT_MS, () => etcdKeys(clientUrl(each), "write:"))));
};

const members = async (member: VmMember, token: string): Promise<void> => {
  await pull([IMAGES.redis, IMAGES.etcd]);
  removeBoxes(ETCD.map(({ name }) => memberBox(name)));
  const volume: VmVolume = `members-${member}`;
  await openVolume(volume, true);
  for (const each of mine(member)) {
    const [client, peer] = [clientUrl(each), peerUrl(each)];
    start(
      memberBox(each.name),
      IMAGES.etcd,
      ["-v", `${filesOf(volume, each.name)}:/data`],
      [
        ...["/usr/local/bin/etcd", "--name", each.name, "--data-dir", "/data/member", "--listen-client-urls", client, "--advertise-client-urls", client],
        // the token gives each group its own ID, thus a new member refuses the members of the group before it
        ...["--listen-peer-urls", peer, "--initial-advertise-peer-urls", peer, "--initial-cluster-token", token, "--initial-cluster", ETCD.map((one) => `${one.name}=${peerUrl(one)}`).join(",")],
      ],
    );
  }
  await grouped(member);
  must("sync");
};

const membersAgain = async (member: VmMember): Promise<void> => {
  await openVolume(`members-${member}`, false);
  for (const { name } of mine(member)) must("docker", "start", memberBox(name));
  await grouped(member);
};

const write = async (kind: string): Promise<void> => {
  if (kind === "members") {
    line("ready");
    for (let seq = 0; ; seq++) {
      try {
        await etcdPut(NEAR, `write:${seq}`, WRITE_LIMIT_MS);
        line(`ack ${VM_SHARED_SUBJECT} ${seq}`);
      } catch {
        // the group has no majority at this time, and the writer goes on with the next write
      }
      await sleep(WRITE_GAP_MS);
    }
  }
  if (kind !== "service") throw new Error(`no writers ${kind}`);
  const writers = await Promise.all(SERVICE.map(async (subject) => ({ id: subject.id, put: await writerOf(subject) })));
  line("ready");
  await Promise.all(
    writers.map(async ({ id, put }) => {
      for (let seq = 0; ; seq++) {
        try {
          await put(`write:${seq}`);
        } catch (error) {
          return line(`${id} stopped at the write ${seq}: ${error instanceof Error ? error.message : String(error)}`);
        }
        line(`ack ${id} ${seq}`);
        await sleep(WRITE_GAP_MS);
      }
    }),
  );
};

const readMembers = async (): Promise<readonly VmPresent[]> => [await readAgain({ id: VM_SHARED_SUBJECT, server: "etcd", box: memberBox("c") }, async () => (await etcdKeys(NEAR, "write:")).map(Number))];

const main = async ([guest, command, input = ""]: readonly string[]): Promise<unknown> => {
  if (guest === "nic") {
    switch (command) {
      case "nic-up":
        return nicUp();
      case "nic-round":
        return nicRound();
      case "echo":
        return echo();
      default:
        throw new Error(`no command ${String(command)} of the guest nic`);
    }
  }
  if (guest !== "base" && guest !== "fault") throw new Error(`no guest ${String(guest)}`);
  switch (command) {
    case "net":
      return net(guest);
    case "serve":
      await startService(true);
      return must("sync");
    case "take":
      return startService(false);
    case "read-service":
      return Promise.all(SERVICE.map((subject) => readAgain({ id: subject.id, server: subject.server, box: serviceBox(subject) }, () => keysOf(subject))));
    case "release":
      return release();
    case "members":
      return members(guest, input);
    case "members-again":
      return membersAgain(guest);
    case "write":
      return write(input);
    case "read-members":
      return readMembers();
    default:
      throw new Error(`no command ${String(command)}`);
  }
};

main(process.argv.slice(2)).then(
  (value) => {
    reply(value ?? null);
    process.exit(0);
  },
  (error: unknown) => {
    process.stderr.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
