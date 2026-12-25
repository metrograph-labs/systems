import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openSwitch, withSockets } from "./vm.ts";
import { VM_NIC_MACS } from "./vm-host.ts";
import { frameReader, openVmSwitch, switchFaults, switchMoves, switchSocket, vmSwitch } from "./vm-switch.ts";

const PORTS = ["card", "standby", "peer"] as const;
const EVERYONE = "ff:ff:ff:ff:ff:ff";
const bytesOf = (mac: string): Buffer => Buffer.from(mac.replaceAll(":", ""), "hex");
const frameOf = (to: string, from: string, body: string = ""): Buffer => Buffer.concat([bytesOf(to), bytesOf(from), Buffer.from([0x88, 0xb5]), Buffer.from(body)]);
const { failover, peer } = VM_NIC_MACS;

describe("the table of the switch", () => {
  it("sends a frame to each other port until it knows the address, and then to one port", () => {
    const table = vmSwitch(PORTS, () => {});
    expect(table.forward("card", frameOf(EVERYONE, failover))).toEqual(["standby", "peer"]);
    expect(table.forward("card", frameOf(peer, failover))).toEqual(["standby", "peer"]);
    // the hub of QEMU gave this reply to the standby too
    expect(table.forward("peer", frameOf(failover, peer))).toEqual(["card"]);
    expect(table.forward("card", frameOf(peer, failover))).toEqual(["peer"]);
  });

  it("sends the replies to the lost port until a frame comes from the new port", () => {
    const moves: unknown[] = [];
    const table = vmSwitch(PORTS, (move) => moves.push(move));
    table.forward("card", frameOf(EVERYONE, failover));
    expect(table.forward("peer", frameOf(failover, peer))).toEqual(["card"]);
    expect(moves).toEqual([]);
    table.forward("standby", frameOf(peer, failover));
    expect(moves).toEqual([{ mac: failover, from: "card", to: "standby" }]);
    expect(table.forward("peer", frameOf(failover, peer))).toEqual(["standby"]);
  });

  it("keeps a frame of its own port, a short frame and an address of a group out", () => {
    const moves: unknown[] = [];
    const table = vmSwitch(PORTS, (move) => moves.push(move));
    table.forward("card", frameOf(EVERYONE, failover));
    expect(table.forward("card", frameOf(failover, peer))).toEqual([]);
    expect(table.forward("card", Buffer.alloc(13))).toEqual([]);
    // no NIC sends from an address of a group: such a source moves nothing
    table.forward("standby", frameOf(peer, EVERYONE));
    table.forward("peer", frameOf(failover, EVERYONE));
    expect(moves).toEqual([]);
  });

  it("forgets the addresses of a port whose link is down, and only these", () => {
    const table = vmSwitch(PORTS, () => {});
    table.forward("card", frameOf(EVERYONE, failover));
    table.forward("peer", frameOf(EVERYONE, peer));
    table.down("card");
    expect(table.forward("peer", frameOf(failover, peer))).toEqual(["card", "standby"]);
    expect(table.forward("card", frameOf(peer, failover))).toEqual(["peer"]);
  });
});

describe("the reader of a port", () => {
  const packets = ["", "a", "a longer body of one frame"].map((body) => frameOf(peer, failover, body));
  const stream = Buffer.concat(packets.flatMap((packet) => [Buffer.from([0, 0, packet.length >> 8, packet.length & 0xff]), packet]));

  it("gives each frame for each size of the chunks", () => {
    for (let size = 1; size <= stream.length; size++) {
      const frames: Buffer[] = [];
      const read = frameReader((bytes) => frames.push(Buffer.from(bytes)));
      for (let at = 0; at < stream.length; at += size) read(stream.subarray(at, at + size));
      expect(frames).toEqual(packets);
    }
  });

  it("refuses a length that no frame has, and does not wait for its bytes", () => {
    expect(() => frameReader(() => {})(Buffer.from([1, 0, 0, 0]))).toThrow(/a frame has 16777216 bytes/);
  });
});

describe("the switch on its sockets", () => {
  const ends: (() => void)[] = [];
  afterEach(() => {
    for (const end of ends.splice(0).reverse()) end();
  });
  const folder = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "vm-switch-"));
    ends.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  /** One NIC of the test: it sends a frame, and it keeps the body of each frame that it gets. */
  const nicAt = async (dir: string, port: string): Promise<{ readonly send: (frame: Buffer) => void; readonly got: string[]; readonly socket: Socket }> => {
    const socket = connect(switchSocket(dir, port));
    ends.push(() => socket.destroy());
    const got: string[] = [];
    socket.on("data", frameReader((frame) => got.push(frame.subarray(14).toString())));
    socket.on("error", () => {});
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    const send = (frame: Buffer): void => {
      const head = Buffer.alloc(4);
      head.writeUInt32BE(frame.length);
      socket.write(Buffer.concat([head, frame]));
    };
    return { send, got, socket };
  };

  it("moves the address of a failover to the standby and back, and writes each move before the reply arrives", async () => {
    const dir = folder();
    // this is the process of the runner: Node removes the types
    const wires = await openSwitch(dir, PORTS);
    ends.push(() => wires.kill("SIGKILL"));
    const [card, standby, other] = [await nicAt(dir, "card"), await nicAt(dir, "standby"), await nicAt(dir, "peer")];
    // the peer answers each frame, as the echo of the guest does
    other.socket.on("data", frameReader((frame) => other.send(frameOf(failover, peer, `echo ${frame.subarray(14).toString()}`))));
    const askFrom = async (nic: typeof card, body: string): Promise<void> => {
      nic.send(frameOf(peer, failover, body));
      await expect.poll(() => nic.got).toContain(`echo ${body}`);
    };
    await askFrom(card, "one");
    expect(switchMoves(dir)).toEqual([]);
    await askFrom(standby, "two");
    expect(switchMoves(dir).map((move) => [move.mac, move.from, move.to])).toEqual([[failover, "card", "standby"]]);
    await askFrom(card, "three");
    expect(switchMoves(dir).map((move) => move.to)).toEqual(["standby", "card"]);
    // no device got the reply of the other one
    expect(card.got.filter((body) => body.startsWith("echo"))).toEqual(["echo one", "echo three"]);
    expect(standby.got.filter((body) => body.startsWith("echo"))).toEqual(["echo two"]);
  });

  it("ends a port that sends a wrong length, and keeps the others", async () => {
    const dir = folder();
    ends.push(await openVmSwitch(dir, PORTS));
    const [card, standby, other] = [await nicAt(dir, "card"), await nicAt(dir, "standby"), await nicAt(dir, "peer")];
    const closed = new Promise<void>((resolve) => card.socket.once("close", () => resolve()));
    card.socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
    await closed;
    standby.send(frameOf(EVERYONE, failover, "hello"));
    await expect.poll(() => other.got).toEqual(["hello"]);
    expect(switchFaults(dir)).toMatchObject([{ port: "card", why: "a frame has 4294967295 bytes, more than 69632", frames: 0 }]);
  });

  it("counts the frames that a full port drops, and writes one line for many of them", async () => {
    const dir = folder();
    ends.push(await openVmSwitch(dir, PORTS));
    const [card, standby] = [await nicAt(dir, "card"), await nicAt(dir, "standby")];
    // this NIC reads nothing: its queue of 4 MiB is full after some frames
    standby.socket.pause();
    const body = "x".repeat(60_000);
    for (let sent = 0; sent < 200; sent++) card.send(frameOf(EVERYONE, failover, body));
    const dropped = () => switchFaults(dir).filter((fault) => fault.port === "standby").reduce((sum, fault) => sum + fault.frames, 0);
    await expect.poll(dropped, { timeout: 5_000 }).toBeGreaterThan(50);
    expect(switchFaults(dir).filter((fault) => fault.port === "standby").every((fault) => fault.why === "a full queue")).toBe(true);
    expect(switchFaults(dir).length).toBeLessThan(20);
    // the port of the peer has no NIC: the broadcasts to it are in the record too
    expect(switchFaults(dir).some((fault) => fault.port === "peer" && fault.why === "no NIC")).toBe(true);
  });

  it("reads the full lines while the switch writes one", async () => {
    const dir = folder();
    ends.push(await openVmSwitch(dir, PORTS));
    const move = { mac: failover, from: "card", to: "standby", at: 1 };
    const text = `${JSON.stringify(move)}\n`;
    appendFileSync(join(dir, "switch-moves.ndjson"), text + text.slice(0, 12));
    expect(switchMoves(dir)).toEqual([move]);
    appendFileSync(join(dir, "switch-moves.ndjson"), text.slice(12));
    expect(switchMoves(dir)).toEqual([move, move]);
  });

  it("starts with no move of an earlier switch, and names a program that made no socket", async () => {
    const dir = folder();
    const first = await openVmSwitch(dir, PORTS);
    const [card, standby] = [await nicAt(dir, "card"), await nicAt(dir, "standby")];
    card.send(frameOf(EVERYONE, failover, "a"));
    await expect.poll(() => standby.got).toEqual(["a"]);
    standby.send(frameOf(EVERYONE, failover, "b"));
    await expect.poll(() => card.got).toEqual(["b"]);
    expect(switchMoves(dir)).toHaveLength(1);
    first();
    ends.push(await openVmSwitch(dir, PORTS));
    expect(switchMoves(dir)).toEqual([]);
    await expect(withSockets("switch", [process.execPath, "-e", "process.exit(3)"], [join(dir, "none.sock")])).rejects.toThrow("the switch did not start: status 3");
  });
});
