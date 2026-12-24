/**
 * The laws of the wire of Ethernet. They give the symbols of a frame, the time on a cable and the negotiation of a
 * link. The time of a frame on the link is `ethernetWireTime` (`./ring.ts`). The numbers of each line code come from
 * IEEE Std 802.3. The clause of each code is in its record.
 */
import { LEAST_FRAME, WIRE_EXTRA } from "./ring.ts";
import { NSEC_PER_SEC, ceilDiv, count, positive, safe } from "./whole.ts";

/** This record is one line code: how a link puts the bits of a frame on its lanes. */
export interface LineCode {
  /** the rate of the frames, in bytes per second, as `ethernetWireTime` takes it */
  readonly rate: number;
  /** the lanes that share the bits of one direction: the pairs of a copper cable, or the lanes of a module */
  readonly lanes: number;
  /** the symbols of one lane in one second */
  readonly symbolRate: number;
  /** the voltages or the light levels of a symbol */
  readonly levels: number;
  /** `bits` bits of the frame go in `symbols` symbols of one lane */
  readonly bits: number;
  readonly symbols: number;
  /** the name of the code */
  readonly code: string;
  /** the clause of IEEE Std 802.3 */
  readonly clause: string;
  /** a shared lane carries the two directions at the same time */
  readonly shared: boolean;
}

const GBIT = 125_000_000;
const optical = (gigabits: number, lanes: number): LineCode => ({ rate: gigabits * GBIT, lanes, symbolRate: (gigabits * 1_000_000_000 * 66) / 64 / lanes, levels: 2, bits: 64, symbols: 66, code: "64b/66b", clause: "", shared: false });

/** The name of a line code of `LINE_CODES`. */
export type LineCodeName = "10BASE-T" | "100BASE-TX" | "1000BASE-T" | "1000BASE-X" | "10GBASE-T" | "10GBASE-R" | "25GBASE-R" | "40GBASE-R4" | "100GBASE-R4" | "50GBASE-R";

/** This record has the line codes that the laws know, by the name of the kind of link. */
export const LINE_CODES: Readonly<Record<LineCodeName, LineCode>> = {
  "10BASE-T": { rate: 1_250_000, lanes: 1, symbolRate: 20_000_000, levels: 2, bits: 1, symbols: 2, code: "Manchester", clause: "14", shared: false },
  "100BASE-TX": { rate: 12_500_000, lanes: 1, symbolRate: 125_000_000, levels: 3, bits: 4, symbols: 5, code: "4B/5B and MLT-3", clause: "24 and 25", shared: false },
  "1000BASE-T": { rate: GBIT, lanes: 4, symbolRate: 125_000_000, levels: 5, bits: 2, symbols: 1, code: "4D-PAM5", clause: "40", shared: true },
  "1000BASE-X": { rate: GBIT, lanes: 1, symbolRate: 1_250_000_000, levels: 2, bits: 8, symbols: 10, code: "8b/10b", clause: "36", shared: false },
  "10GBASE-T": { rate: 10 * GBIT, lanes: 4, symbolRate: 800_000_000, levels: 16, bits: 25, symbols: 8, code: "64b/65b, LDPC and DSQ128", clause: "55", shared: true },
  "10GBASE-R": { ...optical(10, 1), clause: "49" },
  "25GBASE-R": { ...optical(25, 1), clause: "107" },
  "40GBASE-R4": { ...optical(40, 4), clause: "82" },
  "100GBASE-R4": { ...optical(100, 4), clause: "82" },
  // 256b/257b and the Reed-Solomon code (544,514) put 32 bits of the frame in 17 symbols of 2 bits
  "50GBASE-R": { rate: 50 * GBIT, lanes: 1, symbolRate: 26_562_500_000, levels: 4, bits: 32, symbols: 17, code: "256b/257b, RS(544,514) and PAM4", clause: "133 and 134", shared: false },
};

/**
 * This function gives the symbols of one frame on each lane, with its checksum, its preamble and its gap. A frame of 60
 * bytes takes 168 symbols on each pair of 1000BASE-T.
 */
export const frameSymbols = (length: number, line: LineCode): number => {
  const bytes = count(length, "the length");
  const bits = ((bytes < LEAST_FRAME ? LEAST_FRAME : bytes) + WIRE_EXTRA) * 8n;
  return safe(ceilDiv(bits * positive(line.symbols, "the symbols"), positive(line.bits, "the bits") * positive(line.lanes, "the lanes")), "the symbols");
};

/** The speed of light in a vacuum, in metres per second. */
export const LIGHT = 299_792_458;

/**
 * This function gives the time of a signal on a cable, in nanoseconds, rounded up. The velocity is a share of the speed
 * of light, from the data sheet of the cable. A share of 0.68 on 100 m gives 491 ns.
 */
export const propagationTime = (metres: number, velocity: number): number => {
  if (!(metres >= 0) || !Number.isFinite(metres)) throw new Error(`the length of the cable is not a length: ${metres}`);
  if (!(velocity > 0 && velocity <= 1)) throw new Error(`the velocity is not a share of the speed of light: ${velocity}`);
  // the length in millimetres and the share in thousandths are whole numbers
  const numerator = count(Math.round(metres * 1000), "the length of the cable") * NSEC_PER_SEC;
  return safe(ceilDiv(numerator, BigInt(LIGHT) * positive(Math.round(velocity * 1000), "the velocity")), "the time");
};

/**
 * This function gives the chance that the receiver drops a frame, from the bit error rate after the line code. One wrong
 * bit in the frame or in its checksum makes the check fail. The errors are independent, thus a burst of errors gives a
 * smaller chance.
 */
export const frameErrorChance = (length: number, bitErrorRate: number): number => {
  if (!(bitErrorRate >= 0 && bitErrorRate <= 1)) throw new Error(`the bit error rate is not a chance: ${bitErrorRate}`);
  const bits = (Math.max(safe(count(length, "the length"), "the length"), Number(LEAST_FRAME)) + 4) * 8;
  return bitErrorRate === 1 ? 1 : -Math.expm1(bits * Math.log1p(-bitErrorRate));
};

// ---------------------------------------------------------------------------------------------
// the negotiation
// ---------------------------------------------------------------------------------------------

export type Duplex = "full" | "half";

/** A mode of a link on a twisted pair: its speed in Mbit/s, and its duplex. */
export interface LinkMode {
  readonly speed: number;
  readonly duplex: Duplex;
}

/** The setting of one end: it negotiates and offers its modes, or it has one fixed mode. */
export type LinkEnd = { readonly auto: true; readonly modes: readonly LinkMode[] } | ({ readonly auto: false } & LinkMode);

/** The result of the two ends. With a mismatch, the link is up and the two ends have different duplex modes. */
export type LinkResult =
  | { readonly up: true; readonly speed: number; readonly a: Duplex; readonly b: Duplex; readonly mismatch: boolean; readonly why: "negotiated" | "sensed" | "fixed" }
  | { readonly up: false; readonly why: "no common mode" | "two speeds" | "the speed needs a negotiation" };

/** The largest speed that an end can sense, and that an end can fix with no negotiation, in Mbit/s. */
const SENSED_MOST = 100;

const same = (a: LinkMode, b: LinkMode): boolean => a.speed === b.speed && a.duplex === b.duplex;

/** This function checks one end, and it gives the modes of the end. */
const modesOf = (end: LinkEnd): readonly LinkMode[] => {
  const modes = end.auto ? end.modes : [end];
  if (modes.length === 0) throw new Error("an end offers no mode");
  for (const { speed } of modes) positive(speed, "the speed");
  return modes;
};

/**
 * This function gives the link of two ends on a twisted pair. IEEE Std 802.3, clause 28 and annex 28B, has the rules:
 *
 * - Two ends that negotiate take the highest common mode. At one speed, full duplex is higher than half duplex.
 * - An end that negotiates senses the speed of a fixed end at 10 or 100 Mbit/s. It cannot sense the duplex, thus it
 *   takes half duplex. A fixed end with full duplex then gives a mismatch.
 * - 1000BASE-T and each faster kind need the negotiation, because one end gives the clock to the other end.
 * - Two fixed ends need the same speed. Nothing compares their duplex.
 */
export const negotiateLink = (a: LinkEnd, b: LinkEnd): LinkResult => {
  const [first, second] = [modesOf(a), modesOf(b)];
  if (a.auto && b.auto) {
    const best = first.filter((mode) => second.some((other) => same(mode, other))).sort((x, y) => y.speed - x.speed || (x.duplex === "full" ? -1 : 1))[0];
    return best === undefined ? { up: false, why: "no common mode" } : { up: true, speed: best.speed, a: best.duplex, b: best.duplex, mismatch: false, why: "negotiated" };
  }
  if ([a, b].some((end) => !end.auto && end.speed > SENSED_MOST)) return { up: false, why: "the speed needs a negotiation" };
  if (!a.auto && !b.auto) {
    return a.speed === b.speed ? { up: true, speed: a.speed, a: a.duplex, b: b.duplex, mismatch: a.duplex !== b.duplex, why: "fixed" } : { up: false, why: "two speeds" };
  }
  const fixed = (a.auto ? b : a) as LinkMode;
  const senses = (a.auto ? first : second).some((mode) => same(mode, { speed: fixed.speed, duplex: "half" }));
  if (!senses) return { up: false, why: "no common mode" };
  return { up: true, speed: fixed.speed, a: a.auto ? "half" : fixed.duplex, b: b.auto ? "half" : fixed.duplex, mismatch: fixed.duplex === "full", why: "sensed" };
};
