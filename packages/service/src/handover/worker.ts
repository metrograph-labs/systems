import type { Socket } from "node:net";
import { HANDOVER_KIND, isHandoverMessage } from "./protocol.ts";

/**
 * A holder channel is the part of the process of a worker that the handover uses: the IPC channel to
 * the holder. The `process` of a child of `fork()` is a holder channel. A process with no IPC channel has
 * no `send`.
 */
export interface HolderChannel {
  send?: ((message: unknown) => boolean) | undefined;
  on(event: "message", listener: (message: unknown, handle?: unknown) => void): unknown;
  off(event: "message", listener: (message: unknown, handle?: unknown) => void): unknown;
}

/** A connection target is the part of a server that takes a socket: a server of `node:http`, `node:http2` or `node:net`. */
export interface ConnectionTarget {
  emit(event: "connection", socket: Socket): boolean;
  emit(event: "listening"): boolean;
  once(event: "close", listener: () => void): unknown;
}

const processChannel = (): HolderChannel => process as unknown as HolderChannel;

const isSocket = (value: unknown): value is Socket =>
  typeof value === "object" && value !== null && typeof (value as Partial<Socket>).resume === "function" && typeof (value as Partial<Socket>).destroy === "function";

/**
 * This function gives the listen function of a worker for the listener `name` of its holder. Give it
 * as the option `listen` of `httpTransport`, with the option `handover`. The server then gets each socket that the
 * holder accepts on that listener, and it opens no port. The function sends the `listening` event of the server,
 * because a server of `node:http` tracks its connections only after that event. The idle close and the request
 * timeouts of Node need that track. At the close of the server, the function stops the receipt of the sockets.
 */
export const heldListen =
  (name: string, channel: HolderChannel = processChannel()): ((server: ConnectionTarget) => void) =>
  (server: ConnectionTarget): void => {
    const receive = (message: unknown, handle?: unknown): void => {
      if (!isHandoverMessage(message) || message.type !== "socket" || message.listener !== name) return;
      // the client can close the socket between the send and the receipt
      if (!isSocket(handle) || handle.destroyed) return;
      server.emit("connection", handle);
      // the holder accepted the socket with pauseOnConnect: the server reads it from here
      handle.resume();
    };
    channel.on("message", receive);
    server.once("close", () => void channel.off("message", receive));
    server.emit("listening");
  };

/** This function tells the holder that the worker can serve. A process with no IPC channel gives false. */
export const handoverReady = (channel: HolderChannel = processChannel()): boolean =>
  channel.send?.({ kind: HANDOVER_KIND, type: "ready" }) ?? false;

/** This function asks the holder for a swap: a new worker with the code on the disk. A process with no IPC channel gives false. */
export const askSwap = (reason: string, channel: HolderChannel = processChannel()): boolean =>
  channel.send?.({ kind: HANDOVER_KIND, type: "swap", reason }) ?? false;

/**
 * This function gives a promise that ends when no other worker runs. A job that permits one copy only
 * starts after it. A process with no IPC channel has no holder, thus the promise ends at once.
 */
export const whenAlone = (channel: HolderChannel = processChannel()): Promise<void> => {
  if (channel.send === undefined) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const receive = (message: unknown): void => {
      if (!isHandoverMessage(message) || message.type !== "alone") return;
      channel.off("message", receive);
      resolve();
    };
    channel.on("message", receive);
  });
};
