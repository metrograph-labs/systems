import type { FaultWindow } from "@mark1russell7/rigor-chaos";
import type { Cell, Run } from "./cell.ts";
import type { Lab } from "./lab.ts";

/**
 * The pulses of a cell are a schedule of short freezes. An open-loop client sends its arrivals during them. One cell thus
 * has more than one fault, at more than one place. The injector stops the program of a place with SIGSTOP at the start
 * of a pulse. It continues the program with SIGCONT at the end.
 *
 * A pulse is a fault window of rigor-chaos, thus `failureWindows` gives a seeded list of them.
 */

/** A pulse is one freeze of the program of a place: the target, or a proxy hop. Its times are in ms from the start of the schedule of the client. */
export interface FaultPulse extends FaultWindow {
  readonly place: "target" | { readonly hop: string };
}

/** A bracket is the time of the injector around one signal, on the clock of the run. */
interface Bracket {
  readonly t0: number;
  readonly t1: number;
}

/** A pulse stamp tells when the injector stopped and continued the program of one pulse. */
export interface PulseStamp {
  readonly stopped: Bracket;
  readonly continued: Bracket;
}

/** This time is the shortest time from the start of a schedule to its first pulse, in ms. Each order for a signal gets to its sidecar in it. */
export const FIRST_PULSE = 1_000;

/** This time is the most that a signal of a pulse comes after its planned time, in ms. A later signal makes the run void, because the run measured another plan. */
export const PULSE_LATE = 25;

/** This function gives the name of a place in the text of a problem. */
const nameOf = (place: FaultPulse["place"]): string => (place === "target" ? "the target" : `the hop ${place.hop}`);

/** This function gives the program that a pulse stops, or undefined for a place that names none. */
const programOf = (cell: Cell, place: FaultPulse["place"]): string | undefined => {
  if (place === "target") return cell.target.program;
  const hop = cell.topology?.hops.find((each) => each.name === place.hop);
  return hop?.kind === "proxy" ? hop.program : undefined;
};

/**
 * This function gives each problem of the pulses of a cell, before a lab opens. An empty list means that the injector can do them.
 *
 * - The fault `pulses` needs a list of pulses, and only that fault has one.
 * - The client sends on a schedule, because the times count from the start of the schedule.
 * - Each pulse ends after its start, and the next pulse starts after that end.
 * - Each place names the program that gets the signals.
 */
export const pulsesProblems = (cell: Cell): string[] => {
  const { pulses } = cell;
  if (cell.fault !== "pulses") return pulses === undefined ? [] : ["it has pulses, but its fault is not pulses"];
  if (pulses === undefined || pulses.length === 0) return ["its fault is pulses, but it has no pulse"];
  return [
    ...(cell.probe.mode === "schedule" && cell.prediction.detects === null ? [] : ["its pulses need a client on a schedule and a measurement"]),
    ...pulses.flatMap(({ from, to, place }, at) => {
      const after = at === 0 ? FIRST_PULSE : pulses[at - 1]!.to;
      return [
        ...(Number.isFinite(from) && Number.isFinite(to) && to > from ? [] : [`pulse ${at + 1} goes from ${from} ms to ${to} ms`]),
        ...(from >= after ? [] : [`pulse ${at + 1} starts at ${from} ms, before ${after} ms`]),
        ...(programOf(cell, place) === undefined ? [`pulse ${at + 1}: ${nameOf(place)} names no program to signal`] : []),
      ];
    }),
  ];
};

/** This function sends a signal to the program of a place, at once or at an instant of the clock of the run. */
const signal = async (lab: Pick<Lab, "signal" | "event">, place: FaultPulse["place"], name: "STOP" | "CONT", at?: number): Promise<Bracket> => {
  if (place === "target") return lab.signal(name, at);
  const stamp = await lab.event({ hop: place.hop, signal: name }, false, at);
  if (stamp === null) throw new Error(`${nameOf(place)} gave no stamp for ${name}`);
  return stamp;
};

/** This function gives each place of some pulses one time. */
const placesOf = (pulses: readonly FaultPulse[]): readonly FaultPulse["place"][] => [...new Map(pulses.map((pulse) => [nameOf(pulse.place), pulse.place])).values()];

/**
 * This function sends SIGCONT to the program of each place. A program that operates ignores it.
 *
 * - Before the schedule, it starts the sidecar of each place, thus the first pulse does not wait for a new container.
 * - After a run, no program stays stopped, also when a signal of a pulse failed.
 */
export const releasePulses = async (lab: Pick<Lab, "signal" | "event">, pulses: readonly FaultPulse[]): Promise<void> => {
  for (const place of placesOf(pulses)) await signal(lab, place, "CONT");
};

/**
 * This function gives the order for each signal of the pulses, and it resolves with their stamps. `start` is the start of the
 * schedule, in ns on the clock of the run. Each order goes out at once, and the injector waits in the VM for its instant.
 * Thus the length of a pulse does not include the time of a command of Docker.
 */
export const applyPulses = (lab: Pick<Lab, "signal" | "event">, pulses: readonly FaultPulse[], start: number): Promise<readonly PulseStamp[]> =>
  Promise.all(
    pulses.map(async ({ from, to, place }) => {
      const [stopped, continued] = await Promise.all([signal(lab, place, "STOP", start + from * 1e6), signal(lab, place, "CONT", start + to * 1e6)]);
      return { stopped, continued };
    }),
  );

/**
 * This function tells why a run did not get the pulses of its cell, or null when it got them. Each signal must come at its
 * planned time or up to `PULSE_LATE` after it.
 */
export const pulsesVoid = (pulses: readonly FaultPulse[], run: Pick<Run, "events" | "pulses">): string | null => {
  const start = run.events.find((event) => event.ev === "scheduled")?.t;
  if (start === undefined) return "the client never started its schedule";
  if (run.pulses?.length !== pulses.length) return `the run has ${run.pulses?.length ?? 0} of ${pulses.length} pulses`;
  for (const [at, { from, to }] of pulses.entries()) {
    const { stopped, continued } = run.pulses[at]!;
    const late = Math.max((stopped.t1 - start) / 1e6 - from, (continued.t1 - start) / 1e6 - to);
    if (late > PULSE_LATE) return `a signal of pulse ${at + 1} came ${late.toFixed(1)} ms after its time: the run measured another plan`;
  }
  return null;
};
