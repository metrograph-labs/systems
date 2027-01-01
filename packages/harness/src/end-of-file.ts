import type { KernelRecord, ProbeEvent, Run } from "./cell.ts";

/**
 * This module finds the end of a connection in the records of the kernel. The judge of a driver, the
 * judge of an observer and the wait of a run each read it here. Thus the three give one answer.
 */

/** These functions give the states of a state record: before the change, and after it. TCP_ESTABLISHED is 1, TCP_FIN_WAIT1 4, TCP_CLOSE_WAIT 8, TCP_CLOSING 11. */
export const oldState = (record: KernelRecord): number | undefined => (record as { readonly old?: number }).old;
export const newState = (record: KernelRecord): number | undefined => (record as { readonly new?: number }).new;

/** This function gives the instant that a run starts to look for its outcome. It is the fault, the reply before it, or the start of the client. */
export const outsetOf = (run: { readonly events: readonly ProbeEvent[]; readonly fault: Run["fault"] }): number => {
  const ready = run.events.find((event) => event.ev === "ready");
  return run.fault?.t0 ?? ready?.t ?? run.events[0]?.t ?? 0;
};

/**
 * This function gives the arrival of the FIN of the peer of a socket after an instant. On an open socket,
 * it is the change to CLOSE_WAIT. A peer can also send an error message before its FIN, as Pgpool-II does.
 * A program that reads the message can close first, and its socket then does not go to CLOSE_WAIT.
 * The FIN of the peer is then the change to CLOSING, or the start of TIME_WAIT (`tw_enter`).
 * The kernel also writes `tw_enter` for a FIN that did not come, with the state FIN_WAIT2.
 * A close with no data from the peer before it is an act of the program, not an end. That data counts
 * from the instant `told`, which is `after` when the caller gives no other.
 * The run stops the client at its end (the `done` line), and a close after that line is not an end.
 */
export const finOf = (events: readonly ProbeEvent[], records: readonly KernelRecord[], after: number, told: number = after): number | undefined => {
  const later = records.filter((record) => record.mono > after);
  const closeWait = later.find((record) => record.ev === "state" && newState(record) === 8)?.mono;
  if (closeWait !== undefined) return closeWait;
  const stop = events.find((event) => event.ev === "done")?.t ?? Infinity;
  const own = later.find((record) => record.ev === "state" && oldState(record) === 1 && newState(record) === 4)?.mono;
  if (own === undefined || own >= stop) return undefined;
  const message = later.some((record) => record.ev === "rx" && record.mono > told && record.mono < own && (record.seg?.len.value ?? 0) > 0);
  if (!message) return undefined;
  return later.find(
    (record) => record.mono > own && ((record.ev === "state" && newState(record) === 11) || (record.ev === "tw_enter" && record["x"] === 6)),
  )?.mono;
};
