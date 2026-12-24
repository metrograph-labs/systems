/**
 * The terms of route convergence: the time from the failure of a router or a link until the routes of its neighbors
 * move. Each function is pure, and each time is in seconds.
 *
 * A convergence has four terms, one after the other. The detection of the failure is first, and it is usually the longest.
 * The three others are the message to the routers behind the neighbor, the computation of the routes and the write into
 * the kernel.
 *
 * - A link that goes down tells the kernel of each end at once, thus its detection takes no time.
 * - A router that goes silent keeps its links up. Its neighbors learn of it only by a timer that its packets restart. The
 *   last packet came less than one interval before the silence. Thus the timer expires between its length minus one
 *   interval and its length.
 *
 * `packages/cells/src/fabric.ts` has the sources of the two timers of FRRouting, and the lab of layer E3 measures them.
 */

/** A route detector is one timer that finds a silent neighbor, as its length and the interval of the packets that restart it. */
export interface RouteDetector {
  /** The name of the detector, for example `bfd`. */
  readonly name: string;
  /** The interval of the packets that restart the timer, in seconds. */
  readonly interval: number;
  /** The length of the timer from the last packet, in seconds. */
  readonly length: number;
}

/** A route failure is a link that goes down, or a neighbor that goes silent while its links stay up. */
export type RouteFailure = "link-down" | "silence";

/** An interval of a time in seconds: a term is more than `low`, and `high` or less. */
export interface RouteInterval {
  /** The low end, in seconds. The time is more than this value. */
  readonly low: number;
  /** The high end, in seconds. The time is this value or less. */
  readonly high: number;
}

/** The terms after the detection, each as its longest time in seconds. A term that is absent takes no time. */
export interface RouteTerms {
  /** The time of one message from the neighbor to the next router, for example a withdraw of BGP. */
  readonly message?: number | undefined;
  /** The count of the routers that the message goes through one after the other. The default is 0: the neighbor itself moves. */
  readonly routers?: number | undefined;
  /** The time from the first message until the routes are computed, for example the delay of SPF. */
  readonly compute?: number | undefined;
  /** The time of the write of the routes from the daemon into the kernel. */
  readonly install?: number | undefined;
}

/** The convergence of the routes after a failure, with the detector that is the first to find it. */
export interface RouteConvergence extends RouteInterval {
  /** The detector with the earliest latest time, or `link` for a link that goes down. */
  readonly by: string;
}

const whole = (name: string, value: number, least: number): void => {
  if (!Number.isInteger(value) || value < least) throw new RangeError(`${name} is ${value}, not a whole number of ${least} or more`);
};
const time = (name: string, value: number): void => {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${name} is ${value}, not a time of 0 or more`);
};

/** This function gives the hold timer of BGP as a detector. A KEEPALIVE comes each `keepalive`. A hold of 0 is no timer. */
export const bgpHold = (keepalive: number, hold: number): RouteDetector => ({ name: "bgp", interval: keepalive, length: hold });

/** This function gives BFD as a detector: `multiplier` intervals with no packet are a failure. */
export const bfdDetector = (interval: number, multiplier: number): RouteDetector => {
  whole("the multiplier of BFD", multiplier, 1);
  return { name: "bfd", interval, length: interval * multiplier };
};

/** This function gives the dead interval of OSPF as a detector. A Hello comes each `hello`. */
export const ospfDead = (hello: number, dead: number): RouteDetector => ({ name: "ospf", interval: hello, length: dead });

/** This function gives the interval in which one detector finds a silence, or null when its length is 0: the detector is off. */
export const silenceDetection = (detector: RouteDetector): RouteInterval | null => {
  time(`the interval of ${detector.name}`, detector.interval);
  time(`the length of ${detector.name}`, detector.length);
  if (detector.length === 0) return null;
  if (detector.interval > detector.length) throw new RangeError(`the length of ${detector.name} is shorter than its interval: the timer expires with no failure`);
  return { low: detector.length - detector.interval, high: detector.length };
};

/**
 * This function gives the convergence after a failure. The first detector that fires wins, thus the interval of the
 * detection has the smallest `low` and the smallest `high` of the detectors. It gives null when nothing finds the
 * failure: a silence with no detector is a black hole that no route leaves.
 */
export const routeConvergence = (failure: RouteFailure, detectors: readonly RouteDetector[], terms: RouteTerms = {}): RouteConvergence | null => {
  const { message = 0, routers = 0, compute = 0, install = 0 } = terms;
  time("the time of a message", message);
  time("the time of the computation", compute);
  time("the time of the install", install);
  whole("the count of the routers", routers, 0);
  const after = message * routers + compute + install;
  if (failure === "link-down") return { by: "link", low: 0, high: after };
  let first: RouteConvergence | null = null;
  for (const detector of detectors) {
    const found = silenceDetection(detector);
    if (found === null) continue;
    first =
      first === null
        ? { ...found, by: detector.name }
        : { by: found.high < first.high ? detector.name : first.by, low: Math.min(first.low, found.low), high: Math.min(first.high, found.high) };
  }
  return first === null ? null : { ...first, high: first.high + after };
};

/**
 * This function gives the longest time without service of a flow with TCP that starts to retransmit at the failure. The
 * retransmission timer doubles from `rto` to `cap`, thus the first retransmission after the move gets through. The low
 * end is the first retransmission after `convergence.low`, and the high end is the first one after `convergence.high`.
 */
export const flowOutage = (convergence: RouteInterval, rto: number, cap = 120): RouteInterval => {
  if (!(rto > 0) || !(cap >= rto)) throw new RangeError(`the retransmission timer goes from ${rto} to ${cap}, not from a time above 0 to a longer one`);
  const next = (after: number): number => {
    let at = rto;
    let wait = rto;
    while (at <= after) {
      wait = Math.min(cap, wait * 2);
      at += wait;
    }
    return at;
  };
  return { low: next(convergence.low), high: next(convergence.high) };
};
