import type { Extent } from "@mark1russell7/quantity";

/** This amount is a time that the browser holds: the declaration does not know it. */
export const HELD: Extent = { value: "infinite", unit: "s" };

/**
 * This function gives a problem for each knob that a browser holds itself. These knobs are the timers and the counts
 * of its pool, and the frames of its protocol. The types refuse such a knob too. A declaration from JSON has no types, thus the check operates at run time.
 */
export const heldKnobs = (name: string, knobs: object, obeyed: readonly string[]): string[] =>
  Object.keys(knobs)
    .filter((knob) => !obeyed.includes(knob))
    .map((knob) => `${name}'s ${knob} is a knob that a browser holds: a page cannot set it`);

/** This function gives the problems of an address: it must be a URL with one of these protocols, and with no user or password. */
export const addressProblems = (name: string, field: string, address: string, protocols: readonly string[]): string[] => {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return [`${name}'s ${field} is not a URL`];
  }
  if (!protocols.includes(url.protocol)) return [`${name}'s ${field} does not start with ${protocols.map((each) => `${each}//`).join(" or ")}`];
  return url.username !== "" || url.password !== "" ? [`${name}'s ${field} has a user or a password: a browser refuses it`] : [];
};

/** This function gives the port of a URL. A URL omits the port of its protocol. */
export const portOf = (url: URL): number => (url.port !== "" ? Number(url.port) : url.protocol === "https:" || url.protocol === "wss:" ? 443 : 80);

/** This function gives the host of a URL, and an IPv6 address without its brackets. */
export const hostOf = (url: URL): string => url.hostname.replace(/^\[|\]$/g, "");
