// Synthetic records of the Socket.IO cells, for the test of their copy. A record here follows the prediction of its cell, and it
// goes through JSON as a record of a runner does. No number of these records is a measured value, and no page shows one.

import { valueIn } from "@mark1russell7/quantity";
import type { Cell, KernelRecord, ProbeEvent, Run } from "../../harness/src/index.ts";
import { line, runOf } from "./limit-records.ts";

const SECOND = 1_000_000_000;
const MS = 1_000_000;
const CLIENT = "172.21.0.3:59222";
const SERVER = "172.21.0.2:8080";
/** The network namespaces of `runOf`: the one of the client, and the one of the target. */
const NEAR = 11;
const FAR = 22;
/** The last reply before the fault, the last pong of the client, the start of the fault, and the next ping of the server. */
const READY = 2 * SECOND;
const PONG = READY + 100 * MS;
const FAULT = PONG + 300 * MS;
const PING = PONG + 2 * SECOND;

/** This function gives a record of the kernel on a socket of the client. */
const near = (ev: string, mono: number, more: object = {}): KernelRecord => ({ ev, mono, cookie: 1, netns: NEAR, src: CLIENT, dst: SERVER, err: 0, ...more }) as KernelRecord;

/** This function gives a record of the kernel on the socket of the target. */
const far = (ev: string, mono: number, more: object = {}): KernelRecord => ({ ...near(ev, mono), cookie: 2, netns: FAR, src: SERVER, dst: CLIENT, ...more }) as KernelRecord;

const seg = { seg: { seq: 1, len: { value: 40, unit: "B" } } };
const middleOf = (band: { readonly low: Parameters<typeof valueIn>[0]; readonly high: Parameters<typeof valueIn>[0] }): number => Math.round(((valueIn(band.low, "s") + valueIn(band.high, "s")) / 2) * SECOND);

/**
 * This function gives the lines of a stream: the receiver gets each event, but not the first `lost` events after the first one.
 * It gets the first event `repeats` times more, before the next event.
 */
const streamOf = (cell: Cell, lost: number, repeats: number): { readonly emitted: ProbeEvent[]; readonly got: ProbeEvent[] } => {
  const count = cell.probe.count ?? 0;
  const numbers = Array.from({ length: count }, (_, at) => at + 1);
  const at = (n: number): number => READY + n * MS;
  // the last event always arrives, because the harness waits for it
  const gone = count === 2 ? [1].slice(0, lost) : numbers.slice(1, 1 + lost);
  return { emitted: numbers.map((n) => line("emitted", at(n), { n })), got: [...Array.from({ length: repeats }, (_, more) => line("got", at(1) + 2 + more, { n: 1 })), ...numbers.filter((n) => !gone.includes(n)).map((n) => line("got", at(n) + 1, { n }))].sort((a, b) => a.t - b.t) };
};

/**
 * This function gives a run of a Socket.IO cell at the middle of each band of its prediction. `late` moves the detection, in
 * nanoseconds, and `lost` is the count of the lost events.
 */
export const socketIoRun = (cell: Cell, index: number, hz: number, { late = 0, lost }: { readonly late?: number; readonly lost?: number } = {}): Run => {
  const law = cell.prediction;
  if (law.detects !== true) throw new Error(`${cell.name} has no band of a detection`);
  const server = cell.observer === "server";
  const fin = law.from === "peer-closed";
  const start = law.from === "pong-sent" ? PONG : fin ? FAULT + MS : PING;
  const end = start + middleOf(law) + late;
  const own = server ? far : near;
  const named = server ? { peer: CLIENT } : { local: CLIENT };
  const waits = law.reconnects?.waits ?? [];
  const tries: ProbeEvent[] = [];
  let t = end + MS / 10;
  waits.forEach((band, at) => {
    tries.push(line("reconnecting", t, { attempt: at + 1 }), line("dial", t + middleOf(band), { conn: at + 2 }));
    t += middleOf(band) + MS;
  });
  const { delivery } = law;
  const middle = delivery === undefined ? 0 : Math.round((delivery.lost.low + delivery.lost.high) / 2);
  const stream = streamOf(cell, lost ?? middle, delivery?.duplicates.low ?? 0);
  const byClient = cell.probe.sender !== "target";
  const drop = fin ? [] : [line("drop", end - MS / 100, { conn: 1, ...named })];
  const beats = server ? [line("ping", PING, { conn: 1, ...named })] : [line("write", PONG, { conn: 1, ...named, type: "pong" })];
  const client = [
    line("dial", READY - 3 * MS, { conn: 1 }),
    line("connected", READY - 2 * MS, { conn: 1, local: CLIENT }),
    line("status", READY - 2 * MS, { status: "connected", recovered: false }),
    line("sent", READY - MS),
    line("ready", READY),
    ...(server ? [] : beats),
    ...(cell.probe.mode !== "idle" ? [line("sent", FAULT + 10 * MS)] : []),
    ...(server ? [] : drop),
    ...tries,
    ...(delivery === undefined ? [] : [line("status", t + MS, { status: "connected", recovered: delivery.recovered === true }), ...(byClient ? stream.emitted : stream.got)]),
  ].sort((a, b) => a.t - b.t);
  const target = [...(server ? [...beats, ...drop] : []), ...(delivery === undefined ? [] : byClient ? stream.got : stream.emitted)];
  const kernel = [
    near("rx", READY - MS / 20, seg),
    far("rx", READY - MS, seg),
    near("tx", PONG, seg),
    ...(fin ? [far("state", start, { old: 1, new: 4 }), near("state", end, { old: 1, new: 8 })] : [...(server ? [far("tx", PING, seg)] : []), own("tx", end, seg)]),
  ].sort((a, b) => a.mono - b.mono);
  return { ...runOf(index, client, hz), fault: { t0: FAULT, t1: FAULT + 3 * MS }, kernel, server: target };
};
