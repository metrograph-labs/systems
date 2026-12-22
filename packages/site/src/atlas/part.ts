/**
 * The records of the atlas. The atlas is one catalog of the kinds of parts of a network. A part record gives the level of
 * the part, its ports, its states and its facts, each with its source. The 2D mark, the 3D mark, the card and the gauge
 * all read this one record. A scene (`./scene.ts`) is a composition of parts.
 *
 * A level is a place in a system, for example the card or the wire. It is not a protocol layer. The two lists of layers
 * stay in their homes: the layers of the network diagnosis (`@mark1russell7/netdiag`) and the words of the rig map
 * (`RIG_TERMS` of `@mark1russell7/harness/layers`). Each level names the words that it holds, and a test shows that each
 * word is on one level only.
 */
import type { TermName } from "../components/Term.tsx";

/** The levels, from the program at the top to the network beyond the wire. */
export const LEVELS = [
  { id: "guest", title: "The guest", short: "Guest", diagnosis: [], rig: [], what: "A virtual machine with its own kernel, on the host below it." },
  { id: "program", title: "The program", short: "Program", diagnosis: ["dns", "tls", "http"], rig: ["process", "L7", "TLS"], what: "A process in user space, and the protocols that it speaks." },
  { id: "socket", title: "The socket and TCP", short: "Socket", diagnosis: ["tcp"], rig: ["L4"], what: "The end of a connection in the kernel: its state, its buffers and its timers." },
  { id: "stack", title: "The network stack", short: "Stack", diagnosis: ["ip", "route"], rig: ["L3"], what: "The decisions of the kernel for each packet: the filters, the routes and the neighbours." },
  { id: "device", title: "The devices of the kernel", short: "Device", diagnosis: [], rig: [], what: "The network interfaces, their queues and their drivers." },
  { id: "host", title: "The cores, the memory and the bus", short: "Host", diagnosis: [], rig: ["disk"], what: "The hardware between a program and the card." },
  { id: "card", title: "The network card", short: "Card", diagnosis: [], rig: [], what: "The hardware that takes a frame from the memory and gives it to the wire." },
  { id: "wire", title: "The wire", short: "Wire", diagnosis: ["link", "wifi"], rig: [], what: "The medium between two ends, and the parts that put symbols on it." },
  { id: "path", title: "The network beyond the wire", short: "Path", diagnosis: ["path"], rig: [], what: "The switches and the routers up to the other host." },
] as const;

/** The name of a level. */
export type LevelId = (typeof LEVELS)[number]["id"];

/** The place of each level in `LEVELS`. The level at the top has the place 0. */
export const levelRank = (level: LevelId): number => LEVELS.findIndex((each) => each.id === level);

/** The shape of a mark. A shape is one glyph, and many kinds of parts share it. */
export type Shape = "program" | "core" | "memory" | "bus" | "ring" | "queue" | "hook" | "table" | "socket" | "device" | "chip" | "port" | "cable" | "switch";

/** The source of a fact. A text names a document or a file. A link opens it. */
export interface Source {
  readonly text: string;
  readonly href?: string;
}

/** A fact is one value of a part, with its source. */
export interface PartFact {
  readonly label: string;
  readonly value: string;
  readonly source: Source;
}

/** The tone of a state: it operates, it waits, it has a problem, or it does not operate. */
export type Tone = "good" | "idle" | "warning" | "critical";

/** A state of a part, in plain words. */
export interface PartState {
  readonly id: string;
  readonly label: string;
  readonly tone: Tone;
}

/** The record of one kind of part. */
export interface Part {
  readonly id: string;
  readonly level: LevelId;
  readonly title: string;
  /** the name on a mark: 14 characters or fewer */
  readonly short: string;
  readonly shape: Shape;
  /** one or two sentences: what the part does */
  readonly what: string;
  /** the part that holds this part, thus a reader can open the holder */
  readonly inside?: string;
  /** what goes in and out of the part */
  readonly ports: readonly string[];
  readonly states: readonly PartState[];
  readonly facts: readonly PartFact[];
  /** the concepts of the glossary (`TERMS`) that this part shows */
  readonly terms?: readonly TermName[];
}

/** The states that most parts have: the part operates, or it is down. */
export const UP_DOWN: readonly PartState[] = [
  { id: "up", label: "operates", tone: "good" },
  { id: "down", label: "down", tone: "critical" },
];

/** This function gives the source of a page of the documentation of the Linux kernel. */
export const kernelDoc = (page: string): Source => ({ text: `Linux kernel documentation, ${page}`, href: `https://docs.kernel.org/${page}.html` });

/** This function gives the source of a page of the Linux manual. */
export const manPage = (name: string, section: number): Source => ({ text: `${name}(${section})`, href: `https://man7.org/linux/man-pages/man${section}/${name}.${section}.html` });

/** This function gives the source of an RFC. */
export const rfc = (number: number, part?: string): Source => ({ text: `RFC ${number}${part === undefined ? "" : `, ${part}`}`, href: `https://www.rfc-editor.org/rfc/rfc${number}` });

/** This function gives the problems of a catalog, as text. A problem is a double id, a long name, or a wrong holder. */
export const catalogProblems = (parts: readonly Part[]): string[] => {
  const byId = new Map(parts.map((part) => [part.id, part]));
  const problems = parts.length === byId.size ? [] : parts.filter((part) => byId.get(part.id) !== part).map((part) => `two parts have the id ${part.id}`);
  for (const part of parts) {
    if (part.short.length > 14) problems.push(`${part.id}: the short name has more than 14 characters`);
    if (part.states.length === 0) problems.push(`${part.id}: a part has one state or more`);
    const seen = new Set([part.id]);
    let holder = part.inside;
    while (holder !== undefined) {
      if (seen.has(holder)) {
        problems.push(`${part.id}: the part is inside itself`);
        break;
      }
      seen.add(holder);
      const next = byId.get(holder);
      if (next === undefined) {
        problems.push(`${part.id}: no part has the id ${holder}`);
        break;
      }
      holder = next.inside;
    }
  }
  return problems;
};
