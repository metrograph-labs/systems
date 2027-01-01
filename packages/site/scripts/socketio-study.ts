// The cells of Socket.IO as a study with terms, for its exporter and for the test of its copy. The caller loads the
// catalog, as for the study of the egress queue, and this file imports only its types.

import type { SocketIoSpec } from "../../cells/src/socketio.ts";
import type { Cell } from "../../harness/src/index.ts";
import type { LimitCell } from "./limit-copy.ts";
import { socketIoTermsOf } from "./socketio-terms.ts";

/** A delivery cell has its plan ID at the start of its name. D is a stream of the server, and U is a stream of the client. */
const DELIVERY = /^([DU]\d+) (.+)$/;

/** This function tells what a cell tests, from its workload, its observer and its fault. */
const whyOf = ({ mode, observer, fault, tries }: SocketIoSpec): string => {
  if (mode === "stream") return "A stall of the network crosses a stream of numbered events. The cell counts what the receiver lost and what it got again.";
  if (fault === "netem")
    return tries === undefined ? "The delay is less than the wait for a pong. Each ping comes in time, and the connection stays." : "The delay is more than the wait for a pong. The client drops a connection whose server is alive.";
  if (observer === "server") return "Only the timer of the server for a pong can find this fault.";
  return fault === "fin" ? "The kernel tells the client of the FIN at once. The reconnect then waits its backoff before each try." : "Only the timer of the client for a ping can find this fault.";
};

/**
 * This function gives the study of Socket.IO from its catalog: one spec for each cell, in one sequence. A delivery cell
 * has the ID of its plan. The cells of the detection have a number, in the sequence of the catalog.
 */
export const socketIoStudy = (catalog: { readonly SOCKETIO_CELLS: readonly Cell[]; readonly SOCKETIO_SPECS: readonly SocketIoSpec[] }): LimitCell[] => {
  let detections = 0;
  return catalog.SOCKETIO_CELLS.map((cell, index) => {
    const spec = catalog.SOCKETIO_SPECS[index]!;
    if (cell.name !== `SIO ${spec.name}`) throw new Error(`${cell.name}: the spec at its place is "${spec.name}"`);
    const [, plan, name] = DELIVERY.exec(spec.name) ?? [];
    return {
      cell,
      id: `SIO.${plan ?? (detections += 1)}`,
      name: name ?? spec.name,
      why: whyOf(spec),
      terms: (counted) => socketIoTermsOf(cell, counted),
      follows: (count) => `Each of the ${count} counted runs is inside each band of the prediction.`,
    };
  });
};
