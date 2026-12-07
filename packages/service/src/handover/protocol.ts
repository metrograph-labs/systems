/**
 * The messages of a handover, as data. A holder and its workers send them on the IPC channel of each
 * worker. Each message has the field `kind` with the value `HANDOVER_KIND`, thus other messages of the
 * channel do not match.
 */

/** This value is the field `kind` of each message of a handover. */
export const HANDOVER_KIND = "service-handover";

/** The holder sends this message with a socket of the listener `listener`. The worker serves the socket. */
export interface SocketMessage {
  readonly kind: typeof HANDOVER_KIND;
  readonly type: "socket";
  readonly listener: string;
}

/** The worker sends this message when it can serve. Then the holder sends it the new connections. */
export interface ReadyMessage {
  readonly kind: typeof HANDOVER_KIND;
  readonly type: "ready";
}

/** The holder sends this message to stop a worker. The worker then does its staged stop and ends. */
export interface StopMessage {
  readonly kind: typeof HANDOVER_KIND;
  readonly type: "stop";
}

/** The holder sends this message when no other worker runs. Then a worker can start its jobs that permit one copy only. */
export interface AloneMessage {
  readonly kind: typeof HANDOVER_KIND;
  readonly type: "alone";
}

/** A worker sends this message to ask for a swap: a new worker with the code on the disk. */
export interface SwapMessage {
  readonly kind: typeof HANDOVER_KIND;
  readonly type: "swap";
  /** This text tells why the worker asks for the swap. The holder gives it in its events. */
  readonly reason?: string | undefined;
}

/** A handover message is one of the five messages of a handover. */
export type HandoverMessage = SocketMessage | ReadyMessage | StopMessage | AloneMessage | SwapMessage;

const TYPES: ReadonlySet<string> = new Set(["socket", "ready", "stop", "alone", "swap"]);

/** This function tells if a value is a handover message. It reads only the fields of the protocol. */
export const isHandoverMessage = (value: unknown): value is HandoverMessage => {
  if (typeof value !== "object" || value === null) return false;
  const fields = value as Readonly<Record<string, unknown>>;
  if (fields["kind"] !== HANDOVER_KIND || typeof fields["type"] !== "string" || !TYPES.has(fields["type"])) return false;
  if (fields["type"] === "socket") return typeof fields["listener"] === "string";
  if (fields["type"] === "swap") return fields["reason"] === undefined || typeof fields["reason"] === "string";
  return true;
};

/**
 * This shape matches the stop message. A worker under `run()` declares it as a process trigger:
 * `.trigger("ipc-message", { match: HANDOVER_STOP, as: "SIGTERM" })`. Windows cannot give a child a
 * SIGTERM that the child can catch, thus the holder sends a message.
 */
export const HANDOVER_STOP: { readonly kind: typeof HANDOVER_KIND; readonly type: "stop" } = { kind: HANDOVER_KIND, type: "stop" };
