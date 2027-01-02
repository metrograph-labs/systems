import { appendFileSync, existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * This file is a switch between the NICs of QEMU. It learns the port of each MAC address from the source of each frame,
 * as a real switch does. Thus a failover of a NIC works only when the switch learns the new port of the address. The hub
 * of QEMU sends each frame to each port, and it cannot show this.
 *
 * The backend `stream` of QEMU joins one NIC to one Unix socket, and each socket is one port of the switch. A frame on
 * that socket has its length in front, as 4 bytes. The switch has no VLAN, no spanning tree and no age of an address.
 *
 * The runner starts this file with Node, and Node removes the types. Thus this file imports only the modules of Node.
 * It is a process of its own, because the runner waits for some commands with no event loop.
 */

/** One address that came from a different port than before, as the switch learned it. */
export interface VmPortMove {
  readonly mac: string;
  readonly from: string;
  readonly to: string;
  /** This number is the wall time of the runner, in ms. */
  readonly at: number;
}

/** Something that a port of the switch did wrong: it dropped frames, or its connection ended with an error. */
export interface VmPortFault {
  readonly port: string;
  /** This text is `a full queue`, `no NIC`, or the error of the connection. */
  readonly why: string;
  /** This number is the count of the frames that the port dropped, or 0 for an error. */
  readonly frames: number;
  /** This number is the wall time of the runner, in ms. */
  readonly at: number;
}

/** The part of a switch that decides: the ports that a frame goes to. */
export interface VmSwitch {
  /**
   * This function learns the port of the source of a frame, and gives the ports that the frame goes to. A frame to a group
   * or to an unknown address goes to each other port. A frame to an address of its own port goes to no port.
   */
  readonly forward: (from: string, frame: Uint8Array) => readonly string[];
  /** This function removes each address of a port whose link is down. */
  readonly down: (port: string) => void;
}

/** A frame of Ethernet has two addresses of 6 bytes and a type of 2 bytes, or more. */
const HEADER_BYTES = 14;

const macOf = (frame: Uint8Array, at: number): string => Buffer.from(frame.subarray(at, at + 6)).toString("hex").replace(/..(?!$)/g, "$&:");
/** The lowest bit of the first byte marks an address of a group, for example the broadcast address. */
const isGroup = (frame: Uint8Array, at: number): boolean => (frame[at]! & 1) === 1;

/** This function gives a switch with these ports and an empty table. It calls `moved` for each address that changes its port. */
export const vmSwitch = (ports: readonly string[], moved: (move: Omit<VmPortMove, "at">) => void): VmSwitch => {
  const table = new Map<string, string>();
  return {
    forward: (from, frame) => {
      if (frame.length < HEADER_BYTES) return [];
      if (!isGroup(frame, 6)) {
        const mac = macOf(frame, 6);
        const known = table.get(mac);
        table.set(mac, from);
        if (known !== undefined && known !== from) moved({ mac, from: known, to: from });
      }
      const to = isGroup(frame, 0) ? undefined : table.get(macOf(frame, 0));
      if (to === undefined) return ports.filter((port) => port !== from);
      return to === from ? [] : [to];
    },
    down: (port) => {
      for (const [mac, at] of table) if (at === port) table.delete(mac);
    },
  };
};

/** The largest frame of the backend `stream` of QEMU: its buffer has 68 KiB for a packet with offloads. */
const FRAME_LIMIT = 68 * 1024;

/** This function gives a reader of the socket of one port. It calls `frame` for each full frame, and it throws for a length that no frame has. */
export const frameReader = (frame: (bytes: Buffer) => void): ((chunk: Buffer) => void) => {
  let rest: Buffer = Buffer.alloc(0);
  return (chunk) => {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    while (rest.length >= 4) {
      const length = rest.readUInt32BE(0);
      if (length > FRAME_LIMIT) throw new RangeError(`a frame has ${length} bytes, more than ${FRAME_LIMIT}`);
      if (rest.length < 4 + length) return;
      frame(rest.subarray(4, 4 + length));
      rest = rest.subarray(4 + length);
    }
  };
};

/** This function gives the Unix socket of a port, in the folder of the tier. */
export const switchSocket = (out: string, port: string): string => join(out, `switch-${port}.sock`);
/** The file with one line for each move, in the folder of the tier. */
const movesFile = (out: string): string => join(out, "switch-moves.ndjson");

/** The file with one line for each fault, in the folder of the tier. */
const faultsFile = (out: string): string => join(out, "switch-faults.ndjson");

/** The switch can write a line at this time. Thus the text after the last end of a line is not a line yet, and the next read gets it. */
const linesOf = <T>(file: string): readonly T[] => {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .slice(0, -1)
    .map((line) => JSON.parse(line) as T);
};

/** This function gives each move that the switch of a folder wrote, the oldest first. */
export const switchMoves = (out: string): readonly VmPortMove[] => linesOf(movesFile(out));
/** This function gives each fault of a port that the switch of a folder wrote, the oldest first. */
export const switchFaults = (out: string): readonly VmPortFault[] => linesOf(faultsFile(out));

/** A port drops a frame when this count of bytes waits for its NIC, as a switch with a full queue does. */
const QUEUE_BYTES = 4 * 1024 * 1024;
/** A port counts the frames that it drops for this time, in ms, and then writes one line. A line for each frame makes a full port slower. */
const COUNT_MS = 100;

/** This function gives the counter of the dropped frames of each port. It calls `write` one time for each port and reason in `COUNT_MS`. */
const dropCounter = (write: (fault: Omit<VmPortFault, "at">) => void): ((port: string, why: string) => void) => {
  const counts = new Map<string, { readonly port: string; readonly why: string; frames: number }>();
  return (port, why) => {
    const key = JSON.stringify([port, why]);
    const count = counts.get(key);
    if (count !== undefined) {
      count.frames++;
      return;
    }
    counts.set(key, { port, why, frames: 1 });
    setTimeout(() => {
      const ended = counts.get(key)!;
      counts.delete(key);
      write(ended);
    }, COUNT_MS);
  };
};

/**
 * This function opens the switch of a folder: one Unix socket for each port, the file of the moves and the file of the faults.
 * It returns when each port listens. Start it before QEMU, because QEMU connects one time. The returned function closes the ports.
 */
export const openVmSwitch = async (out: string, ports: readonly string[]): Promise<() => void> => {
  for (const file of [movesFile(out), faultsFile(out)]) writeFileSync(file, "");
  const writeLine = (file: string, value: VmPortMove | VmPortFault): void => appendFileSync(file, `${JSON.stringify(value)}\n`);
  let open = true;
  // the folder can be gone after the close, and the end of a connection is then no fault
  const fault = (value: Omit<VmPortFault, "at">): void => {
    if (open) writeLine(faultsFile(out), { ...value, at: Date.now() });
  };
  const drop = dropCounter(fault);
  const nics = new Map<string, Socket>();
  // the line is in the file before the frame goes on, thus a reader that saw the reply also sees the move
  const table = vmSwitch(ports, (move) => writeLine(movesFile(out), { ...move, at: Date.now() }));
  const servers = ports.map((port): Server => {
    rmSync(switchSocket(out, port), { force: true });
    return createServer((nic) => {
      // one port has one NIC: a new connection takes the place of the old one
      nics.get(port)?.destroy();
      nics.set(port, nic);
      const read = frameReader((frame) => {
        const head = Buffer.alloc(4);
        head.writeUInt32BE(frame.length);
        const packet = Buffer.concat([head, frame]);
        for (const to of table.forward(port, frame)) {
          const other = nics.get(to);
          if (other === undefined) drop(to, "no NIC");
          else if (other.writableLength >= QUEUE_BYTES) drop(to, "a full queue");
          else other.write(packet);
        }
      });
      nic.on("data", (chunk: Buffer) => {
        try {
          read(chunk);
        } catch (thrown) {
          nic.destroy(thrown instanceof Error ? thrown : new Error(String(thrown)));
        }
      });
      // the close comes after each error, and it takes the port down
      nic.on("error", (error) => fault({ port, why: error.message, frames: 0 }));
      nic.on("close", () => {
        if (nics.get(port) !== nic) return;
        nics.delete(port);
        table.down(port);
      });
    });
  });
  await Promise.all(
    servers.map(
      (server, index) =>
        new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(switchSocket(out, ports[index]!), resolve);
        }),
    ),
  );
  return () => {
    open = false;
    for (const nic of nics.values()) nic.destroy();
    for (const server of servers) server.close();
  };
};

// the runner starts the switch as `node vm-switch.ts <folder> <port>...`, and stops it with a signal
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [out, ...ports] = process.argv.slice(2);
  if (out === undefined || ports.length < 2) throw new Error("the switch takes a folder and two ports or more");
  await openVmSwitch(out, ports);
}
