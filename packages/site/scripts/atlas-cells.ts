/**
 * The cells of the labs for the atlas. Each cell gives the shape of its scene (`LabShape`), the band of its prediction and its
 * measured values. Many cells have one shape, thus the file holds each shape one time. The page of the atlas reads the file
 * `src/atlas/cells.json`, and `atlas-cells.test.ts` compares the file with the cells of the labs. After a change of the cells,
 * write the file again with `npx vitest run scripts/atlas-cells.test.ts -u`.
 */
import { valueIn, type Quantity } from "@mark1russell7/quantity";
import { isSiblingPlace, type Cell } from "../../harness/src/cell.ts";
import { limitsOf } from "../../harness/src/layers.ts";
import type { KindCell } from "../../kind/src/cell.ts";
import type { AtlasCell, AtlasCells } from "../src/atlas/cells.ts";
import { isFault, type FaultId } from "../src/atlas/faults.ts";
import type { Cuts, Detector, LabShape } from "../src/atlas/lab.ts";

/** This function gives the id of a fault of a cell. It throws a `RangeError` for a fault that the atlas does not know. */
const faultOf = (name: string): FaultId => {
  if (!isFault(name)) throw new RangeError(`the atlas has no fault ${name}: add it to src/atlas/faults.ts`);
  return name;
};

const KERNEL_TIMER = /\b(keepalive|retrans_giveup|expire_established|syn_giveup)\b/;
const PEER = /rx\.|reset|\bFIN\b|close|GOAWAY|stream ends|toxic/;

/** This function gives what tells the observer of a cell, from the timer of its prediction. */
export const detectorOf = (prediction: object): Detector => {
  const { detects, timer } = prediction as { readonly detects?: boolean; readonly timer?: string };
  if (detects === false) return "none";
  if (timer === undefined) return "measured";
  return KERNEL_TIMER.test(timer) ? "kernel" : PEER.test(timer) ? "peer" : "program";
};

/** This function gives a word for the type of a fault: the toxic, the words of netem or the act of a hop event. */
const howOf = (cell: Cell): string | undefined => {
  if (cell.fault === "toxic") return cell.toxic?.type.replaceAll("_", " ");
  if (cell.fault === "netem") return ["delay", "loss", "duplicate", "reorder", "corrupt"].filter((word) => cell.netem?.includes(word)).join(" and ") || undefined;
  const event = cell.event;
  if (event === undefined) return undefined;
  if ("signal" in event) return event.signal === "HUP" ? "reloads" : event.signal === "STOP" ? "waits" : "stops";
  return "console" in event ? "waits" : "reloads";
};

/** This function removes the keys with no value, thus two equal shapes have the same text. */
const compact = <T extends object>(value: { readonly [K in keyof T]: T[K] | undefined }): T => Object.fromEntries(Object.entries(value).filter(([, each]) => each !== undefined)) as T;

/** This function gives the shape of a harness cell. */
export const shapeOf = (cell: Cell): LabShape => {
  const at = cell.faultAt;
  const observer = cell.observer;
  const event = cell.fault === "hop-event" ? cell.event?.hop : undefined;
  const limits = limitsOf(cell);
  const isGroup = [cell.group, cell.replicaSet, cell.cluster, cell.kafka, cell.etcd].some((group) => group !== undefined);
  const place = typeof at === "object" && "hop" in at ? { at: at.hop, toward: at.toward } : isSiblingPlace(at) ? { at: at.sibling } : typeof at === "object" ? { role: at.role as "primary" | "replica", cuts: at.cuts as Cuts | undefined } : { at: at ?? event ?? (observer === "server" ? "client" : undefined) };
  const hops = cell.topology?.hops.map((hop) => compact<{ name: string; kind: "router" | "proxy"; form?: string }>({ name: hop.name, kind: hop.kind, form: hop.kind === "router" ? hop.form : undefined })) ?? [];
  return compact<LabShape>({
    lab: cell.topology?.fabric !== undefined ? "fabric" : isGroup ? "group" : "pair",
    fault: faultOf(cell.fault),
    hops: hops.length === 0 ? undefined : hops,
    ...place,
    observer: observer === "server" ? "server" : undefined,
    drops: cell.drops,
    how: howOf(cell),
    limits: limits.length === 0 ? undefined : limits,
    detector: detectorOf(cell.prediction),
  } as LabShape);
};

/** The triggers of kind that act on Redis, when the service has one. */
const ON_REDIS: ReadonlySet<string> = new Set(["blackhole", "rst", "latency", "peer-gone-without-close", "freeze-process"]);

/** This function gives the shape of a kind cell. */
export const shapeOfKind = (cell: KindCell): LabShape => {
  const { kind, partition, middlebox } = cell.trigger;
  const redis = cell.declaration?.redis !== null && cell.declaration?.redis !== undefined;
  const onRedis = redis && partition !== true && ON_REDIS.has(kind);
  const vip = "vip" in cell && cell.vip !== undefined;
  return compact<LabShape>({
    lab: "cluster",
    fault: faultOf(kind),
    mode: cell.mode,
    mesh: cell.mesh?.mode,
    redis: redis ? true : undefined,
    at: onRedis ? "redis" : undefined,
    how: middlebox !== undefined ? "middlebox" : kind === "freeze-process" && !onRedis ? (vip ? "the agent that announces the address" : "the agent of one node") : undefined,
    detector: cell.mesh === undefined ? "program" : "measured",
  } as LabShape);
};

/** A measured cell of a copy of the site, in the form that the atlas keeps. */
export interface Measured {
  readonly decision: string;
  readonly median: number | null;
  readonly runs: readonly number[];
  readonly unit?: string;
  readonly href: string;
}

/** This function rounds a time to a microsecond. */
const micro = (value: number): number => Math.round(value * 1e6) / 1e6;

const seconds = (time: Quantity | undefined): number | undefined => (time === undefined ? undefined : micro(valueIn(time, "s")));

/** This function gives the cells and the shapes of the atlas. `measured` gives the record of a cell by its name, or nothing. */
export const atlasCells = (cells: readonly Cell[], kinds: readonly KindCell[], measured: (cell: { readonly name: string; readonly id?: string }) => Measured | undefined): AtlasCells => {
  const shapes: LabShape[] = [];
  const places = new Map<string, number>();
  const placeOf = (shape: LabShape): number => {
    const text = JSON.stringify(shape);
    const known = places.get(text);
    if (known !== undefined) return known;
    places.set(text, shapes.length);
    return shapes.push(shape) - 1;
  };
  const rowOf = (cell: { readonly name: string; readonly id?: string }, shape: LabShape, low: number | undefined, high: number | undefined, timer: string | undefined): AtlasCell => {
    const record = measured(cell);
    return compact<AtlasCell>({
      name: cell.name,
      shape: placeOf(shape),
      band: low === undefined || high === undefined ? undefined : [low, high],
      timer,
      decision: record?.decision,
      median: record?.median === null || record?.median === undefined ? undefined : micro(record.median),
      runs: record === undefined || record.runs.length === 0 ? undefined : record.runs.map(micro),
      unit: record?.unit,
      href: record?.href,
    } as AtlasCell);
  };
  return {
    cells: [
      ...cells.map((cell) => {
        const law = cell.prediction as { readonly low?: Quantity; readonly high?: Quantity; readonly timer?: string };
        return rowOf(cell, shapeOf(cell), seconds(law.low), seconds(law.high), law.timer);
      }),
      ...kinds.map((cell) => {
        const band = (cell.prediction as { readonly band?: { readonly lo: Quantity; readonly hi: Quantity } | null }).band ?? undefined;
        return rowOf(cell, shapeOfKind(cell), seconds(band?.lo), seconds(band?.hi), undefined);
      }),
    ],
    shapes,
  };
};
