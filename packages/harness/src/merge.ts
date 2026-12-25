/**
 * The merge of two branches of a document after a partition between two sites. A CRDT library has no transport, thus this is a
 * transport of the harness, and the document is a parameter (`BranchDocument`). `merge-peer.ts` holds the connection.
 *
 * The protocol has three frames. At a new connection, each peer sends the version of its document. A peer answers a version
 * with the update that the other one does not have. A beat shows that the connection is alive.
 *
 * The law gives the time from the heal of the route to two equal documents, after a partition that ended the old connection. Its
 * terms are the wait for a connection, the round trips, the slow start of TCP, and the merge of the library.
 * The first three have no part of the library. A control with a document that does no work (`logDocument`) measures them alone.
 *
 * This file holds the frames, the law and the control as pure functions.
 */

/** A document with branches, as the transport sees it. The bytes are those of the library. */
export interface BranchDocument {
  /** This method gives what the document holds, in the form that `updateSince` reads. */
  version(): Uint8Array;
  /** This method gives each change that a document of this version does not have. */
  updateSince(version: Uint8Array): Uint8Array;
  /** This method merges an update. A change that the document has already does nothing. */
  merge(update: Uint8Array): void;
  /** This method gives a text that is equal for two documents with the same content. */
  digest(): string;
}

/** The kinds of the frames, with the byte of each one. */
export const FRAME_KINDS: { readonly version: 1; readonly update: 2; readonly beat: 3 } = { version: 1, update: 2, beat: 3 };
export type FrameKind = keyof typeof FRAME_KINDS;
/** One frame. */
export interface Frame {
  readonly kind: FrameKind;
  readonly body: Uint8Array;
}
/** A frame has a header of this size: its kind, then the length of its body as 4 bytes. */
const HEADER = 5;
/** A body has at most this size. A larger one is a stream that is not of this protocol. */
export const FRAME_LIMIT: number = 256 * 1024 * 1024;

/** This function gives the bytes of a frame. */
export const encodeFrame = ({ kind, body }: Frame): Uint8Array => {
  if (body.length > FRAME_LIMIT) throw new RangeError(`a frame of ${body.length} bytes is over the limit of ${FRAME_LIMIT}`);
  const bytes = new Uint8Array(HEADER + body.length);
  bytes[0] = FRAME_KINDS[kind];
  new DataView(bytes.buffer).setUint32(1, body.length);
  bytes.set(body, HEADER);
  return bytes;
};

/**
 * This function makes a reader of a stream. It takes the bytes as the socket gives them, and it gives each frame that is
 * whole. A connection that ends in a frame gives nothing of that frame.
 */
export const frameReader = (): ((chunk: Uint8Array) => Frame[]) => {
  const names = new Map(Object.entries(FRAME_KINDS).map(([name, byte]) => [byte as number, name as FrameKind]));
  let chunks: Uint8Array[] = [];
  let held = 0;
  let needed = HEADER;
  return (chunk) => {
    chunks.push(chunk);
    held += chunk.length;
    const frames: Frame[] = [];
    // the join of the chunks waits for a whole frame, thus a large update is copied one time
    while (held >= needed) {
      const bytes = new Uint8Array(Buffer.concat(chunks, held));
      const length = new DataView(bytes.buffer).getUint32(1);
      const kind = names.get(bytes[0]!);
      if (kind === undefined || length > FRAME_LIMIT) throw new Error(`the stream has a frame of the kind ${bytes[0]} with ${length} bytes`);
      const end = HEADER + length;
      if (held < end) {
        chunks = [bytes];
        needed = end;
        return frames;
      }
      frames.push({ kind, body: bytes.slice(HEADER, end) });
      chunks = [bytes.subarray(end)];
      held -= end;
      needed = HEADER;
    }
    return frames;
  };
};

/** The first flight of TCP on a new connection: ten segments of 1,460 bytes, the default of Linux. */
export const FIRST_FLIGHT: number = 14_600;

/**
 * This function gives the round trips that a transfer adds to its first flight. The slow start of TCP doubles the flight at each
 * round trip. The law has no limit of the bandwidth, thus it is for a link where the round trip is the cost.
 */
export const flightTrips = (bytes: number): number => {
  if (!(Number.isFinite(bytes) && bytes >= 0)) throw new RangeError(`${bytes} is not a count of bytes`);
  return Math.max(0, Math.ceil(Math.log2(bytes / FIRST_FLIGHT + 1)) - 1);
};

/** What the law needs. Each time is in ms, and `a` is the peer that opens the connection. */
export interface MergePlan {
  /** The round trip between the two sites. */
  readonly trip: number;
  /** The longest time of one try to connect, and the wait after a failed one. */
  readonly connectMs: number;
  readonly retryMs: number;
  /** The size of the update that each peer sends, in bytes. */
  readonly sent: Readonly<Record<"a" | "b", number>>;
  /** The time of the merge in each peer. The control has zero here. */
  readonly merge: Readonly<Record<"a" | "b", number>>;
}

/** The earliest and the latest time in ms from the heal to the end of the merge in each peer. */
export type MergeLaw = Readonly<Record<"a" | "b", { readonly least: number; readonly most: number }>>;

/**
 * This function gives the law. The peer `a` connects in one round trip and sends its version, and `b` sends its own when it sees
 * the connection. Thus the update of `b` arrives at `a` after two round trips, and the one of `a` arrives at `b` half a round trip
 * later. A try that started before the heal can fail, thus the last start is one try and one wait after the heal.
 */
export const mergeLaw = (plan: MergePlan): MergeLaw => {
  const wait = plan.connectMs + plan.retryMs;
  const end = (trips: number, bytes: number, merge: number) => {
    const least = (trips + flightTrips(bytes)) * plan.trip + merge;
    return { least, most: wait + least };
  };
  return { a: end(2, plan.sent.b, plan.merge.a), b: end(2.5, plan.sent.a, plan.merge.b) };
};

/**
 * This function gives the time in ms from the open connection to the merge, in each peer. It has no wait for a connection. After
 * its connection, each peer waits one round trip for the first flight of the other one.
 *
 * The version of `b` is a packet of the flight of its update. Thus an update that almost fills a flight can need one round trip more.
 */
export const exchangeLaw = ({ trip, sent, merge }: Pick<MergePlan, "trip" | "sent" | "merge">): Readonly<Record<"a" | "b", number>> => ({
  a: (1 + flightTrips(sent.b)) * trip + merge.a,
  b: (1 + flightTrips(sent.a)) * trip + merge.b,
});

const text = new TextDecoder();
const bytesOf = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

/** The control: a document that holds the lines of each author, in the order of that author. */
export interface LogDocument extends BranchDocument {
  /** This method adds a line of the author of this document. */
  append(line: string): void;
}

/**
 * This function makes the control. A merge adds the lines that the document does not have, thus it does almost no work. The time
 * of a run with it is the time of the transport.
 */
export const logDocument = (author: string): LogDocument => {
  const logs = new Map<string, string[]>();
  const sorted = (): [string, string[]][] => [...logs].sort(([one], [two]) => (one < two ? -1 : 1));
  return {
    append(line) {
      const lines = logs.get(author);
      // the list grows in place: a copy for each line makes a long branch quadratic
      if (lines === undefined) logs.set(author, [line]);
      else lines.push(line);
    },
    version: () => bytesOf(Object.fromEntries(sorted().map(([name, lines]) => [name, lines.length]))),
    updateSince(version) {
      const known = new Map(Object.entries(JSON.parse(text.decode(version)) as Record<string, number>));
      const parts = sorted().map(([name, lines]) => ({ name, from: known.get(name) ?? 0, lines: lines.slice(known.get(name) ?? 0) }));
      return bytesOf(parts.filter((part) => part.lines.length > 0));
    },
    merge(update) {
      for (const { name, from, lines } of JSON.parse(text.decode(update)) as { name: string; from: number; lines: string[] }[]) {
        const held = logs.get(name) ?? [];
        // a gap is an update for another version: the next exchange of the versions gives the lines
        if (from <= held.length) logs.set(name, [...held, ...lines.slice(held.length - from)]);
      }
    },
    digest: () => JSON.stringify(sorted()),
  };
};
