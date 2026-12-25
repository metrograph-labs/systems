import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { MERGE_RECORD_FORMAT, MERGE_TIMERS, mergeRecordProblems, type MergeRecord } from "./merge-lab.ts";
import { openMergePeer, type MergeEvent, type MergePeer, type MergeTimers } from "./merge-peer.ts";
import { CONTROL_DOCUMENT, editLine, mergeProgram, mergeReadingProblems, openMergePair, type MergeLine, type MergeReading } from "./merge-run.ts";
import { FIRST_FLIGHT, FRAME_KINDS, encodeFrame, exchangeLaw, flightTrips, frameReader, logDocument, mergeLaw, type Frame, type LogDocument } from "./merge.ts";

const bytes = (length: number, seed = 0): Uint8Array => Uint8Array.from({ length }, (_, index) => (index * 31 + seed) % 256);

describe("the frames", () => {
  const frames: Frame[] = [
    { kind: "version", body: bytes(3) },
    { kind: "beat", body: bytes(0) },
    { kind: "update", body: bytes(5_000, 7) },
    { kind: "update", body: bytes(1) },
  ];
  const stream = new Uint8Array(Buffer.concat(frames.map(encodeFrame)));

  it("reads each frame again, for each size of the chunks", () => {
    for (const size of [1, 2, 4, 5, 6, 13, 1_460, stream.length]) {
      const read = frameReader();
      const found: Frame[] = [];
      for (let at = 0; at < stream.length; at += size) found.push(...read(stream.slice(at, at + size)));
      expect(found).toEqual(frames);
    }
  });

  it("gives nothing of a frame that is not whole", () => {
    const read = frameReader();
    const cut = stream.length - 1;
    expect(read(stream.slice(0, cut))).toEqual(frames.slice(0, 3));
    expect(read(stream.slice(cut))).toEqual(frames.slice(3));
  });

  it("refuses a stream that is not of this protocol", () => {
    expect(() => frameReader()(new TextEncoder().encode("GET / HTTP/1.1"))).toThrow(/a frame of the kind 71/);
    expect(() => frameReader()(Uint8Array.from([FRAME_KINDS.update, 255, 255, 255, 255]))).toThrow(/with 4294967295 bytes/);
  });
});

describe("the law of the merge", () => {
  it("adds a round trip each time that the flight doubles", () => {
    expect([0, 1, FIRST_FLIGHT, FIRST_FLIGHT + 1, 3 * FIRST_FLIGHT, 3 * FIRST_FLIGHT + 1, 7 * FIRST_FLIGHT].map(flightTrips)).toEqual([0, 0, 0, 1, 1, 2, 2]);
    for (let size = 1; size < 1e9; size *= 3) {
      const trips = flightTrips(size);
      const sent = (count: number): number => FIRST_FLIGHT * (2 ** (count + 1) - 1);
      expect(sent(trips)).toBeGreaterThanOrEqual(size);
      if (trips > 0) expect(sent(trips - 1)).toBeLessThan(size);
    }
    expect(() => flightTrips(-1)).toThrow(RangeError);
  });

  it("gives each peer its time, with the merge of the library as one term", () => {
    const control = { trip: 140, connectMs: 1_000, retryMs: 200, sent: { a: 100, b: 100_000 }, merge: { a: 0, b: 0 } };
    // the update of b needs two more flights
    expect(mergeLaw(control)).toEqual({ a: { least: 560, most: 1_760 }, b: { least: 350, most: 1_550 } });
    const library = mergeLaw({ ...control, merge: { a: 900, b: 30 } });
    expect(library.a.least - mergeLaw(control).a.least).toBe(900);
    expect(library.b.most - mergeLaw(control).b.most).toBe(30);
  });
});

describe("the control document", () => {
  it("merges two branches in each order, and an update two times does nothing", () => {
    const [a, b] = [logDocument("a"), logDocument("b")];
    for (const line of ["1", "2", "3"]) a.append(line);
    b.append("x");
    const [fromA, fromB] = [a.updateSince(b.version()), b.updateSince(a.version())];
    for (const update of [fromB, fromB]) a.merge(update);
    for (const update of [fromA, fromA]) b.merge(update);
    expect(a.digest()).toBe(b.digest());
    expect(a.updateSince(b.version())).toEqual(new TextEncoder().encode("[]"));
  });

  it("does not take an update with a gap before it", () => {
    const [a, b] = [logDocument("a"), logDocument("b")];
    a.append("1");
    const old = a.version();
    a.append("2");
    b.merge(a.updateSince(old));
    expect(b.digest()).toBe("[]");
  });
});

/** A relay between the two peers. A cut route drops each byte and each new connection, and the two ends see no close. */
const relayTo = async (port: number) => {
  let cut = false;
  /** The count of the bytes to the listener that still pass, or null for no limit. */
  let budget: number | null = null;
  const sockets = new Set<Socket>();
  const server = createServer((near) => {
    sockets.add(near);
    near.on("error", () => undefined);
    if (cut) return;
    const far = connect(port, "127.0.0.1");
    sockets.add(far);
    far.on("error", () => undefined);
    near.on("data", (chunk: Buffer) => {
      if (cut) return;
      if (budget !== null && chunk.length >= budget) {
        far.write(chunk.subarray(0, budget));
        budget = null;
        cut = true;
      } else far.write(chunk);
    });
    far.on("data", (chunk: Buffer) => cut || near.write(chunk));
    near.on("close", () => cut || far.destroy());
    far.on("close", () => cut || near.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    cut: () => (cut = true),
    cutAfter: (count: number) => (budget = count),
    heal: () => (cut = false),
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
};

describe("two peers with a partition between them", () => {
  const TIMERS: MergeTimers = { connectMs: 200, retryMs: 20, beatMs: 20, silenceMs: 150 };
  const open: { close(): unknown }[] = [];
  afterEach(async () => {
    for (const each of open.splice(0).reverse()) await each.close();
  });

  const pair = async () => {
    const documents: Record<"a" | "b", LogDocument> = { a: logDocument("a"), b: logDocument("b") };
    const events: Record<"a" | "b", MergeEvent[]> = { a: [], b: [] };
    const b = await openMergePeer({ document: documents.b, at: { listen: 0, host: "127.0.0.1" }, timers: TIMERS, emit: (event) => events.b.push(event) });
    open.push(b);
    const relay = await relayTo(b.port!);
    open.push(relay);
    const a = await openMergePeer({ document: documents.a, at: { connect: relay.port, host: "127.0.0.1" }, timers: TIMERS, emit: (event) => events.a.push(event) });
    open.push(a);
    const peers: Record<"a" | "b", MergePeer> = { a, b };
    const edit = (site: "a" | "b", line: string): void => {
      documents[site].append(line);
      peers[site].push();
    };
    const until = async (what: string, done: () => boolean): Promise<void> => {
      for (let left = 1_000; !done(); left -= 1) {
        if (left === 0) throw new Error(`no ${what}: ${JSON.stringify(events).slice(-1_500)}`);
        await sleep(5);
      }
    };
    const equal = (): boolean => documents.a.digest() === documents.b.digest();
    const count = (site: "a" | "b", ev: MergeEvent["ev"]): number => events[site].filter((event) => event.ev === ev).length;
    return { documents, events, relay, edit, until, equal, count };
  };

  it("holds two branches in the partition, and merges them after the heal", async () => {
    const { documents, events, relay, edit, until, equal, count } = await pair();
    edit("a", "before");
    await until("first merge", () => equal() && documents.b.digest().includes("before"));
    relay.cut();
    await until("end of the dead connection", () => count("a", "close") > 0 && count("b", "close") > 0);
    expect(events.a.find((event) => event.ev === "close")?.why).toBe("the silence");
    for (let line = 0; line < 50; line += 1) for (const site of ["a", "b"] as const) edit(site, `${site} ${line}`);
    await sleep(300);
    expect(equal()).toBe(false);
    relay.heal();
    await until("merge after the heal", equal);
    // the event of a merge has what the law and the record need
    const merged = events.b.findLast((event) => event.ev === "merged")!;
    expect(merged.digest).toBe(documents.b.digest());
    expect(merged.bytes).toBeGreaterThan(50);
    expect(merged.ms).toBeGreaterThanOrEqual(0);
  });

  it("merges nothing of an update that a partition cut, and the next connection sends it whole", async () => {
    const { documents, relay, edit, until, equal, count } = await pair();
    await until("first connection", () => count("a", "sent") > 0 && count("b", "sent") > 0);
    const before = documents.b.digest();
    relay.cutAfter(1_000);
    edit("a", "x".repeat(20_000));
    await until("end of the cut connection", () => count("b", "close") > 0);
    expect(documents.b.digest()).toBe(before);
    relay.heal();
    await until("whole update", equal);
    expect(documents.b.digest()).toContain("x".repeat(20_000));
  });

  it("ends a connection that does not speak the protocol, and takes the next one", async () => {
    const document = logDocument("b");
    const events: MergeEvent[] = [];
    const peer = await openMergePeer({ document, at: { listen: 0, host: "127.0.0.1" }, timers: TIMERS, emit: (event) => events.push(event) });
    open.push(peer);
    const stranger = connect(peer.port!, "127.0.0.1");
    stranger.on("error", () => undefined);
    // a socket that nobody reads does not see its end
    stranger.resume();
    stranger.write("GET / HTTP/1.1\r\n\r\n");
    await new Promise((resolve) => stranger.on("close", resolve));
    expect(events.find((event) => event.ev === "close")?.why).toMatch(/a frame of the kind 71/);
    const good = logDocument("a");
    good.append("hello");
    open.push(await openMergePeer({ document: good, at: { connect: peer.port!, host: "127.0.0.1" }, timers: TIMERS, emit: () => undefined }));
    for (let left = 400; document.digest() !== good.digest() && left > 0; left -= 1) await sleep(5);
    expect(document.digest()).toBe(good.digest());
  });
});

/** A port that no program has at this instant. */
const freePort = async (): Promise<number> => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
};

describe("a run between two programs", () => {
  const TIMERS: MergeTimers = { connectMs: 200, retryMs: 20, beatMs: 50, silenceMs: 400 };
  const FAST = { trip: 0, timers: TIMERS, slackMs: 5_000 };

  it("makes two branches in the partition and merges them after the heal, for a second run too", async () => {
    const port = await freePort();
    const relay = await relayTo(port);
    const pair = await openMergePair({ wrap: { a: [], b: [] }, at: { a: { connect: relay.port, host: "127.0.0.1" }, b: { listen: port, host: "127.0.0.1" } }, timers: TIMERS });
    try {
      const never = async (): Promise<void> => expect.unreachable("a run with no edit makes no partition");
      for (const edits of [0, -1, 1.5]) await expect(pair.run({ edits, holdMs: 0, cut: never, heal: never })).rejects.toThrow(`${edits} edits make no branch`);
      const fails = (what: string) => async (): Promise<void> => Promise.reject(new Error(what));
      let heals = 0;
      await expect(pair.run({ edits: 1, holdMs: 0, cut: fails("no cut"), heal: async () => void (heals += 1) })).rejects.toThrow("no cut");
      expect(heals).toBe(1);
      await expect(pair.run({ edits: 1, holdMs: 0, cut: fails("no cut"), heal: fails("no heal") })).rejects.toThrow(/heal failed: Error: no cut; Error: no heal/);
      for (const edits of [100, 5_000]) {
        let inside = 0;
        const reading = await pair.run({ edits, holdMs: 200, cut: async () => relay.cut(), heal: async () => relay.heal(), inside: async () => (inside += 1) });
        expect(mergeReadingProblems(reading, FAST)).toEqual([]);
        expect(inside).toBe(1);
        expect(reading).toMatchObject({ edits, branched: true, early: 0 });
        for (const { sent, closed } of Object.values(reading.peers)) {
          // each edit has 14 bytes in the update: 11 of its text, two quotes and a comma
          expect(sent).toBeGreaterThanOrEqual(edits * 14);
          expect(sent).toBeLessThan(edits * 14 + 100);
          expect(closed).toBeGreaterThan(0);
        }
      }
    } finally {
      await pair.close();
      relay.close();
    }
  }, 60_000);

  it("names the peer that ends and its cause", async () => {
    const at = { a: { connect: await freePort(), host: "127.0.0.1" }, b: { listen: 0, host: "127.0.0.1" } };
    const document = { ...CONTROL_DOCUMENT, factory: "noDocument" };
    await expect(openMergePair({ wrap: { a: [], b: [] }, at, timers: TIMERS, document })).rejects.toThrow(/the peer [ab] ended with the exit code 1: [^]*has no function noDocument/);
    await expect(openMergePair({ wrap: { a: ["/no/such/program"], b: ["/no/such/program"] }, at, timers: TIMERS })).rejects.toThrow(/ENOENT/);
    const noisy = ["/bin/sh", "-c", 'echo hello; exec "$@"', "sh"];
    await expect(openMergePair({ wrap: { a: noisy, b: [] }, at, timers: TIMERS })).rejects.toThrow("the peer a wrote a line that is not a record: hello");
  }, 60_000);

  it("writes a line for each group of edits, and ends with its input", async () => {
    const [input, out] = [new PassThrough(), new PassThrough()];
    const document = { module: new URL("./merge.ts", import.meta.url).href, factory: "logDocument" };
    const ended = mergeProgram({ author: "b", at: { listen: 0, host: "127.0.0.1" }, timers: TIMERS, document }, input, out);
    input.end("2\n0\n");
    await ended;
    out.end();
    const lines = (await text(out)).trim().split("\n").map((line) => JSON.parse(line) as MergeLine);
    expect(lines.map((line) => line.ev)).toEqual(["listen", "edited", "edited"]);
    expect(lines[1]!.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(lines[2]!.digest).toBe(lines[1]!.digest);
  });

  it("refuses an input that is not a count, and closes its peer", async () => {
    const input = new PassThrough();
    const document = { module: new URL("./merge.ts", import.meta.url).href, factory: "logDocument" };
    input.end("-1\n");
    await expect(mergeProgram({ author: "b", at: { listen: 0, host: "127.0.0.1" }, timers: TIMERS, document }, input, new PassThrough())).rejects.toThrow("-1 is not a count of edits");
  });
});

/** A reading that the law gives, with a wait of 300 ms for a connection and 5 ms of the machine. */
const lawful = (edits: number): MergeReading => {
  const sent = { a: edits * 14 + 30, b: edits * 14 + 30 };
  const exchange = exchangeLaw({ trip: 40, sent, merge: { a: 2, b: 2 } });
  const peer = (site: "a" | "b", open: number) => ({ closed: 1_100, opens: 1, open, merged: open + exchange[site] + 5, work: 2, sent: sent[site] });
  return { edits, healMs: 120, branched: true, early: 0, peers: { a: peer("a", 340), b: peer("b", 360) } };
};

const lawfulRecord = (change: Partial<MergeRecord> = {}): MergeRecord => ({
  format: MERGE_RECORD_FORMAT,
  at: "2026-12-25T00:00:00.000Z",
  code: { commit: "0123456789abcdef0123456789abcdef01234567", dirty: false },
  substrate: {} as MergeRecord["substrate"],
  images: { frr: { tag: `frr:1@sha256:${"a".repeat(64)}` } },
  containerlab: "0.82.0",
  node: "v26.0.0",
  document: "logDocument",
  links: { ab: 40, ac: 80, bc: 60 },
  timers: MERGE_TIMERS,
  trip: 40.3,
  reached: { b: false, c: false },
  drops: { direct: 9, detour: 2 },
  moved: false,
  reading: lawful(1_000),
  ...change,
});

describe("the gate of a merge record", () => {
  it("takes the record of the law for each size of the branches", () => {
    for (const edits of [500, 10_000, 100_000]) expect(mergeRecordProblems(lawfulRecord({ reading: lawful(edits) }))).toEqual([]);
  });

  it("the sizes of the lab are far from a border of a flight", () => {
    // the first flight can have two more segments, or the packet of the version too, and the count of the round trips stays
    for (const [edits, trips] of [[500, 0], [10_000, 3], [100_000, 6]] as const) {
      const bytes = edits * (editLine("a", 0).length + 3);
      expect(flightTrips(bytes + 1_460 + 100)).toBe(trips);
      expect(flightTrips((bytes / 12) * 10)).toBe(trips);
    }
  });

  it("refuses a partition that does not cut each route", () => {
    expect(mergeRecordProblems(lawfulRecord({ reached: { b: false, c: true } }))).toEqual(["site a got an echo from c in the partition"]);
    expect(mergeRecordProblems(lawfulRecord({ drops: { direct: 9, detour: 0 } }))).toEqual(["the partition dropped no packet on the detour link"]);
    expect(mergeRecordProblems(lawfulRecord({ moved: true }))).toEqual(["a route moved, thus the heal of the partition is not one instant"]);
    expect(mergeRecordProblems(lawfulRecord({ trip: 140 }))).toEqual(["the round trip to b is 140 ms, not 40 ms"]);
    const slow = { ab: 40, ac: 80, bc: 90 } as unknown as MergeRecord["links"];
    expect(mergeRecordProblems(lawfulRecord({ links: slow }))).toEqual(["the link bc has a delay of 90 ms, not 60 ms"]);
  });

  it("refuses a run with no branches, with a merge in the partition or with two connections", () => {
    const reading = lawful(1_000);
    expect(mergeRecordProblems(lawfulRecord({ reading: { ...reading, branched: false, early: 1 } }))).toEqual([
      "the two documents were equal before the heal, thus the run has no merge",
      "1 merges came in the partition",
    ]);
    const two = { ...reading, peers: { ...reading.peers, a: { ...reading.peers.a, opens: 2 } } };
    expect(mergeRecordProblems(lawfulRecord({ reading: two }))).toEqual(["a: 2 connections after the heal, not 1"]);
  });

  it("refuses an exchange or a wait that the law does not give", () => {
    const reading = lawful(1_000);
    const withB = (change: Partial<MergeReading["peers"]["b"]>): MergeRecord => lawfulRecord({ reading: { ...reading, peers: { ...reading.peers, b: { ...reading.peers.b, ...change } } } });
    expect(mergeRecordProblems(withB({ open: 367 }))).toEqual(["b: the exchange took 40 ms, not 42 ms to 142 ms"]);
    expect(mergeRecordProblems(withB({ open: 200 }))).toEqual(["b: the exchange took 207 ms, not 42 ms to 142 ms"]);
    expect(mergeRecordProblems(withB({ open: 1_000, merged: 1_050 }))).toEqual(["b: the documents were equal 1050 ms after the heal, not 102 ms to 922 ms"]);
    expect(mergeRecordProblems(withB({ open: 40, merged: 85 }))).toEqual(["b: the documents were equal 85 ms after the heal, not 102 ms to 922 ms"]);
  });
});
