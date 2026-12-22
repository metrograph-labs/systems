import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { encodeFrame, frameReader, type BranchDocument, type FrameKind } from "./merge.ts";

/**
 * One peer of the merge after a partition. It holds one connection to the other peer, and it opens a new one after a failure.
 * The protocol and the law are in `merge.ts`.
 */

/** The timers of a peer in ms. The law reads `connectMs` and `retryMs`. */
export interface MergeTimers {
  /** One try to connect ends after this time. */
  readonly connectMs: number;
  /** The wait between the end of a connection or of a try, and the next try. It is fixed, thus the law has one bound. */
  readonly retryMs: number;
  /** The interval of the beats. */
  readonly beatMs: number;
  /** A connection with no byte for this time is dead. A partition ends it, because TCP alone waits for minutes. */
  readonly silenceMs: number;
}

/** One line of a peer. The time `t` is CLOCK_MONOTONIC in ns, as in the other clients of the harness. */
export interface MergeEvent {
  readonly ev: "listen" | "open" | "sent" | "merged" | "close";
  readonly t: number;
  /** The size of the update, for `sent` and `merged`. */
  readonly bytes?: number;
  /** The time of the merge in ms, for `merged`. */
  readonly ms?: number;
  readonly digest?: string;
  readonly why?: string;
}

/** What a peer needs. A peer listens, or it connects to a host and a port. */
export interface MergePeerOptions {
  readonly document: BranchDocument;
  readonly at: { readonly listen: number; readonly host?: string } | { readonly connect: number; readonly host: string };
  readonly timers: MergeTimers;
  readonly emit: (event: MergeEvent) => void;
}

/** An open peer. */
export interface MergePeer {
  /** The port of a peer that listens, or null. */
  readonly port: number | null;
  /**
   * This method sends each change since the last update that this peer sent. It can hold a change that came from the other peer, and
   * a merge ignores that one. With no connection, the next one sends the changes.
   */
  push(): void;
  close(): Promise<void>;
}

const now = (): number => Number(process.hrtime.bigint());

/** This function opens a peer. A peer that listens gives its port when the function returns. */
export const openMergePeer = async ({ document, at, timers, emit }: MergePeerOptions): Promise<MergePeer> => {
  let closed = false;
  let retry: NodeJS.Timeout | undefined;
  let server: Server | undefined;
  /** The open connection, and the last version that the other peer told on it. */
  let link: { readonly socket: Socket; theirs: Uint8Array | null } | null = null;

  const send = (socket: Socket, kind: FrameKind, body: Uint8Array): void => {
    socket.write(encodeFrame({ kind, body }));
  };
  const answer = (): void => {
    if (link?.theirs == null) return;
    const update = document.updateSince(link.theirs);
    send(link.socket, "update", update);
    // the other peer has these changes when the update arrives. A lost one comes again with the versions of the next connection
    link.theirs = document.version();
    emit({ ev: "sent", t: now(), bytes: update.length });
  };

  /** This function holds a socket until its end. The next connection starts with the versions, thus nothing of this one stays. */
  const hold = (socket: Socket, ended: () => void): void => {
    // a new connection of the other peer shows that the old one is dead
    link?.socket.destroy(new Error("a new connection"));
    const mine = { socket, theirs: null as Uint8Array | null };
    link = mine;
    let why = "the other peer closed";
    const read = frameReader();
    const beat = setInterval(() => send(socket, "beat", new Uint8Array()), timers.beatMs);
    // the time-out of a socket also restarts at a write, thus the beats of this peer hide a partition from it
    const fresh = (): NodeJS.Timeout => setTimeout(() => socket.destroy(new Error("the silence")), timers.silenceMs);
    let silence = fresh();
    socket.setNoDelay(true);
    socket.on("data", (chunk: Buffer) => {
      clearTimeout(silence);
      silence = fresh();
      try {
        for (const { kind, body } of read(chunk)) {
          if (kind === "version") {
            mine.theirs = body;
            answer();
          } else if (kind === "update") {
            const start = now();
            document.merge(body);
            const end = now();
            emit({ ev: "merged", t: end, bytes: body.length, ms: (end - start) / 1e6, digest: document.digest() });
          }
        }
      } catch (error) {
        socket.destroy(error as Error);
      }
    });
    socket.on("error", (error) => (why = error.message));
    socket.on("close", () => {
      clearInterval(beat);
      clearTimeout(silence);
      if (link === mine) link = null;
      emit({ ev: "close", t: now(), why });
      ended();
    });
    emit({ ev: "open", t: now() });
    send(socket, "version", document.version());
  };

  const dial = (port: number, host: string): void => {
    const again = (): void => {
      if (!closed) retry = setTimeout(() => dial(port, host), timers.retryMs);
    };
    const socket = connect({ port, host });
    const limit = setTimeout(() => socket.destroy(), timers.connectMs);
    const failed = (): void => {
      clearTimeout(limit);
      again();
    };
    const refused = (): void => undefined;
    socket.on("error", refused);
    socket.once("close", failed);
    socket.once("connect", () => {
      clearTimeout(limit);
      socket.off("close", failed);
      if (closed) socket.destroy();
      else hold(socket, again);
    });
    trying = socket;
  };
  let trying: Socket | undefined;

  let port: number | null = null;
  if ("listen" in at) {
    const listener = createServer((socket) => hold(socket, () => undefined));
    server = listener;
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(at.listen, at.host, resolve);
    });
    port = (listener.address() as AddressInfo).port;
    emit({ ev: "listen", t: now() });
  } else dial(at.connect, at.host);

  return {
    port,
    push: answer,
    async close() {
      closed = true;
      clearTimeout(retry);
      trying?.destroy();
      link?.socket.destroy();
      await new Promise<void>((resolve) => (server === undefined ? resolve() : server.close(() => resolve())));
    },
  };
};
