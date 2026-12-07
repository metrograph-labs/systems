/**
 * The handover entry keeps the ports of a service open across a restart of its worker process. A holder
 * process opens each port and gives each accepted socket to the live worker. A swap starts the new worker,
 * gives it the new connections when it is ready, and then stops the old worker. Thus a restart refuses no
 * connection. The entry uses only `node:net` and the clock.
 */
export type { AloneMessage, HandoverMessage, ReadyMessage, SocketMessage, StopMessage, SwapMessage } from "./handover/protocol.ts";
export { HANDOVER_KIND, HANDOVER_STOP, isHandoverMessage } from "./handover/protocol.ts";
export type { HolderEvent, PortHolder, PortHolderOptions, SwapOutcome, WorkerChannel } from "./handover/holder.ts";
export { portHolder } from "./handover/holder.ts";
export type { ConnectionTarget, HolderChannel } from "./handover/worker.ts";
export { askSwap, handoverReady, heldListen, whenAlone } from "./handover/worker.ts";
