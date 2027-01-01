/**
 * One frame on a wire between two hosts. The settings give the medium, the two ends, the length of the cable and the
 * fault. This module gives the scene, and the story of the frame with the times of the laws of
 * `@mark1russell7/algebra`. The time in a PHY is not in the story, because each chip has its own value.
 */
import { LINE_CODES, ethernetWireTime, frameErrorChance, frameSymbols, negotiateLink, propagationTime, type LineCodeName, type LinkEnd, type LinkMode } from "@mark1russell7/algebra";
import { convert, format, quantity } from "@mark1russell7/quantity";
import type { PartFact } from "./part.ts";
import { withFault, type Scene, type SceneLink, type SceneNode } from "./scene.ts";
import { inSequence, type Hop, type Step, type Story } from "./story.ts";

export type Medium = "copper" | "fiber" | "dac" | "radio";

const mode = (speed: number, duplex: LinkMode["duplex"] = "full"): LinkMode => ({ speed, duplex });
const slow = [mode(10, "half"), mode(10), mode(100, "half"), mode(100)];

/** The settings of a copper end that the page offers. */
export const ENDS = {
  "auto-10g": { label: "Negotiates, up to 10 Gbit/s", end: { auto: true, modes: [...slow, mode(1000), mode(10_000)] } },
  "auto-1g": { label: "Negotiates, up to 1 Gbit/s", end: { auto: true, modes: [...slow, mode(1000)] } },
  "auto-100m": { label: "Negotiates, up to 100 Mbit/s", end: { auto: true, modes: slow } },
  "fixed-100-full": { label: "Fixed: 100 Mbit/s, full", end: { auto: false, ...mode(100) } },
  "fixed-100-half": { label: "Fixed: 100 Mbit/s, half", end: { auto: false, ...mode(100, "half") } },
  "fixed-10-full": { label: "Fixed: 10 Mbit/s, full", end: { auto: false, ...mode(10) } },
} as const satisfies Record<string, { readonly label: string; readonly end: LinkEnd }>;
export type EndName = keyof typeof ENDS;

/** The line codes that a medium with a module carries. */
export const LINES: Readonly<Record<"fiber" | "dac", readonly LineCodeName[]>> = {
  fiber: ["1000BASE-X", "10GBASE-R", "25GBASE-R", "40GBASE-R4", "50GBASE-R", "100GBASE-R4"],
  dac: ["10GBASE-R", "25GBASE-R", "40GBASE-R4", "50GBASE-R", "100GBASE-R4"],
};

/** The velocity of a signal in each medium, as a share of the speed of light: typical values, not the values of one cable. */
export const VELOCITY: Readonly<Record<Exclude<Medium, "radio">, number>> = { copper: 0.68, fiber: 0.68, dac: 0.7 };

export interface WireSettings {
  readonly medium: Medium;
  /** the two ends of a copper cable */
  readonly endA: EndName;
  readonly endB: EndName;
  /** the line codes of the two modules of a fiber or a DAC */
  readonly lineA: LineCodeName;
  readonly lineB: LineCodeName;
  readonly metres: number;
  /** the length of the frame with its header, in bytes */
  readonly frame: number;
  /** the exponent of the bit error rate, for example -6, or null for a line with no errors */
  readonly errors: number | null;
  readonly fault: "none" | "cut" | "flap";
}

export const WIRE_DEFAULTS: WireSettings = { medium: "copper", endA: "auto-1g", endB: "auto-1g", lineA: "10GBASE-R", lineB: "10GBASE-R", metres: 100, frame: 1514, errors: null, fault: "none" };

/** The presets of the page: each one is a change of the defaults, with one sentence. */
export const WIRE_PRESETS: ReadonlyArray<{ readonly id: string; readonly label: string; readonly settings: Partial<WireSettings> }> = [
  { id: "copper", label: "Copper, 1 Gbit/s", settings: {} },
  { id: "fiber", label: "Fiber, 10 Gbit/s", settings: { medium: "fiber", metres: 2000 } },
  { id: "dac", label: "DAC, 100 Gbit/s", settings: { medium: "dac", lineA: "100GBASE-R4", lineB: "100GBASE-R4", metres: 3 } },
  { id: "radio", label: "Radio", settings: { medium: "radio" } },
  { id: "mismatch", label: "Duplex mismatch", settings: { endB: "fixed-100-full" } },
  { id: "speeds", label: "Two speeds", settings: { endA: "fixed-10-full", endB: "fixed-100-full" } },
  { id: "errors", label: "Errors on the line", settings: { errors: -5 } },
  { id: "cut", label: "A cut", settings: { fault: "cut" } },
  { id: "flap", label: "A flap", settings: { fault: "flap" } },
];

/** The link that the two ends make: its line code, or the reason that it is down. */
export type WireLink = { readonly up: true; readonly line: LineCodeName; readonly a: string; readonly b: string; readonly mismatch: boolean; readonly how: string } | { readonly up: false; readonly why: string };

const COPPER_LINES: Readonly<Record<number, LineCodeName>> = { 10: "10BASE-T", 100: "100BASE-TX", 1000: "1000BASE-T", 10_000: "10GBASE-T" };
const HOW = { negotiated: "The two ends negotiate, and the highest common mode wins.", sensed: "One end negotiates. It senses the speed of the fixed end, and it takes half duplex.", fixed: "The two ends have fixed modes." };
const DOWN = { "no common mode": "The two ends have no common mode.", "two speeds": "The two ends have different speeds.", "the speed needs a negotiation": "This speed needs a negotiation at the two ends." };

/** This function gives the link of the settings. */
export const linkOf = (settings: WireSettings): WireLink => {
  if (settings.medium !== "copper") {
    return settings.lineA === settings.lineB ? { up: true, line: settings.lineA, a: "full", b: "full", mismatch: false, how: "The two modules use one line code." } : { up: false, why: DOWN["two speeds"] };
  }
  const result = negotiateLink(ENDS[settings.endA].end, ENDS[settings.endB].end);
  return result.up ? { up: true, line: COPPER_LINES[result.speed]!, a: result.a, b: result.b, mismatch: result.mismatch, how: HOW[result.why] } : { up: false, why: DOWN[result.why] };
};

const MODULE = { copper: ["phy"], fiber: ["serdes", "transceiver"], dac: ["serdes"], radio: ["phy"] } as const;
const MEDIUM_PART = { copper: "cable", fiber: "fiber", dac: "dac", radio: "radio" } as const;

/** The scene with no fault: the MAC and the parts of each end, with the medium between them. */
const sceneOf = (medium: Medium): Scene => {
  const parts = MODULE[medium];
  const end = (side: "a" | "b"): SceneNode[] => ["mac", ...parts].map((part) => ({ id: `${part}-${side}`, part, side }));
  const chain = (ids: readonly string[]): SceneLink[] => ids.slice(1).map((to, index) => ({ from: ids[index]!, to, kind: index === 0 ? "bus" : "wire" }));
  return {
    id: `wire-${medium}`,
    title: "One frame between two hosts",
    // the laws have no time of a radio channel, thus that scene is a sketch
    kind: medium === "radio" ? "sketch" : "sample",
    nodes: [...end("a"), { id: "medium", part: MEDIUM_PART[medium] }, ...end("b")],
    links: [...chain(["mac-a", ...parts.map((part) => `${part}-a`), "medium"]), ...chain(["mac-b", ...parts.map((part) => `${part}-b`), "medium"])],
  };
};

/** The scene of each medium, for the gauge. */
export const WIRE_SCENES: readonly Scene[] = (["copper", "fiber", "dac", "radio"] as const).map(sceneOf);

const LAW = { text: "The laws of this site, `@mark1russell7/algebra`" };
const fact = (label: string, value: string): PartFact => ({ label, value, source: LAW });
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 5 });

/** This function gives the symbols of one second, for example `125 MBd`. */
export const sayBaud = (rate: number): string => (rate >= 1e9 ? `${number.format(rate / 1e9)} GBd` : `${number.format(rate / 1e6)} MBd`);

const chance = (value: number): string => (value === 0 ? "0" : value >= 0.001 ? format(convert(quantity(value, "ratio"), "%"), { significant: 2 }) : `1 in ${number.format(Number((1 / value).toPrecision(2)))}`);

/** This function gives the story and the scene of one frame. */
export const wireOf = (settings: WireSettings): { readonly scene: Scene; readonly story: Story; readonly link: WireLink } => {
  const { medium, metres, frame, errors, fault } = settings;
  const base = sceneOf(medium);
  const parts = MODULE[medium];
  const near = `${parts.at(-1)!}-a`;
  const far = `${parts.at(-1)!}-b`;
  const first = `${parts[0]}-a`;
  const last = `${parts[0]}-b`;
  const link = linkOf(settings);
  const step = (from: string, to: string, token: Step["token"], label: string, more: Partial<Step> = {}): Step => ({ from, to, token, label, takes: 0, ...more });
  const lost = (label: string): Step[] => [step(near, near, "symbols", label), step(first, "mac-a", "interrupt", "The end tells the MAC that the link is down. The kernel shows NO-CARRIER."), step(last, "mac-b", "interrupt", "The far end is down too.")];
  const down = (scene: Scene, headline: string, steps: readonly Step[], cuts: ReadonlyArray<readonly [string, string]>, state?: string) => ({
    link,
    scene: withFault(scene, { states: { "mac-a": "no-carrier", "mac-b": "no-carrier", [near]: "no-signal", [far]: "no-signal", ...(state === undefined ? {} : { medium: state }) }, cuts }),
    story: { headline, hops: inSequence(steps) },
  });

  if (medium === "radio") {
    return {
      link: { up: false, why: "The laws have no time of a radio channel." },
      scene: base,
      story: {
        headline: "The stations share one channel. The receiver sends an ACK for each frame.",
        hops: inSequence([
          step("mac-a", "phy-a", "packet", "The station listens. It waits a random time after the channel is free."),
          step("phy-a", "medium", "symbols", "The radio sends the frame as symbols on many carriers."),
          step("medium", "phy-b", "symbols", "The far radio makes the bits again."),
          step("phy-b", "mac-b", "packet", "The MAC checks the frame.", { verdict: "good" }),
          step("medium", "phy-a", "symbols", "The ACK comes back on the same channel."),
        ]),
      },
    };
  }
  if (fault === "cut") return down(base, "The cable is cut. The two ends lose the signal, and no frame goes out.", lost("The end finds no signal on the medium."), [[near, "medium"]], "cut");
  if (!link.up) return down(base, `The link is down. ${link.why}`, [step(near, "medium", "symbols", "Each end sends its signal."), ...lost("The end finds no signal that it knows.")], []);

  const line = LINE_CODES[link.line];
  const wire = ethernetWireTime(frame, line.rate);
  const cable = propagationTime(metres, VELOCITY[medium]);
  const symbols = frameSymbols(frame, line);
  const drop = errors === null ? 0 : frameErrorChance(frame, 10 ** errors);
  const flap = fault === "flap" ? inSequence([...lost("The signal goes away for a moment. The link goes down."), step(near, "medium", "symbols", `The signal is back. ${link.how}`)]) : [];
  const at = (from: string, to: string, token: Hop["token"], label: string, begin: number, end: number, more: Partial<Hop> = {}): Hop => ({ from, to, token, label, start: quantity(begin, "ns"), end: quantity(end, "ns"), ...more });
  const lanes = line.lanes === 1 ? "one lane" : `each of ${line.lanes} lanes`;
  const middle = (side: "a" | "b", begin: number): Hop[] => {
    const ids = parts.map((part) => `${part}-${side}`);
    const pairs = ids.slice(1).map((to, index) => [ids[index]!, to] as const);
    return (side === "a" ? pairs : pairs.map(([from, to]) => [to, from] as const).reverse()).map(([from, to]) => at(from, to, "symbols", side === "a" ? "The module makes light from the signal." : "The module makes the signal from the light.", begin, begin + wire));
  };
  const story: Story = {
    headline:
      link.mismatch
        ? `The link is up at ${link.line} with a duplex mismatch. The end with half duplex stops a frame when the other end sends.`
        : drop > 0
          ? `The receiver drops ${chance(drop)} of the frames, because their checksum is wrong.`
          : `The frame is at the far MAC after ${number.format((wire + cable) / 1000)} µs: ${number.format(wire / 1000)} µs on the wire and ${number.format(cable / 1000)} µs in the cable.`,
    hops: [
      ...flap,
      ...(flap.length > 0 ? [] : [at(near, "medium", "symbols", link.how, 0, 0)]),
      at("mac-a", first, "packet", "The MAC adds the preamble, the checksum and the gap.", 0, wire),
      ...middle("a", 0),
      at(near, "medium", "symbols", `The frame becomes ${number.format(symbols)} symbols on ${lanes}.`, 0, wire),
      at("medium", far, "symbols", "The first symbol is at the far end after the time of the cable.", cable, cable + wire),
      ...middle("b", cable),
      at(last, "mac-b", "packet", "The far end makes the bits of the frame again.", cable, cable + wire),
      at("mac-b", "mac-b", "packet", drop > 0 ? "A frame with a wrong bit has a wrong checksum. TCP sends its data again." : "The MAC compares the checksum.", cable + wire, cable + wire, { verdict: drop > 0 ? "drop" : "good" }),
    ],
  };
  const facts: Readonly<Record<string, readonly PartFact[]>> = {
    medium: [fact("Length", `${number.format(metres)} m`), fact("Time of the signal", `${number.format(cable)} ns, at ${VELOCITY[medium]} of the speed of light`), ...(drop > 0 ? [fact("Frames with a wrong bit", chance(drop))] : [])],
    [near]: [fact("Line code", `${link.line}: ${line.code}`), fact("Symbols of one lane", sayBaud(line.symbolRate)), fact("Symbols of this frame on one lane", number.format(symbols)), fact("Duplex", link.a)],
    [far]: [fact("Line code", `${link.line}: ${line.code}`), fact("Duplex", link.b)],
  };
  const states = {
    ...(drop > 0 ? { medium: "errors", [far]: "errors", "mac-b": "drops" } : {}),
    ...(link.mismatch ? { [link.a === "half" ? near : far]: "half" } : {}),
  };
  const scene = withFault(base, { states });
  return { link, story, scene: { ...scene, nodes: scene.nodes.map((node) => (facts[node.id] === undefined ? node : { ...node, facts: facts[node.id]! })) } };
};
