/**
 * The gauge of the coverage of the atlas. A row is one thing that needs a visual: a concept of the glossary, a fault of
 * the labs, a cell or a part. A row with no visual is a gap. Each known gap has a reason, and a test holds the list. A
 * new thing with no visual fails the test. A gap that is closed must leave the list.
 */
import { TERMS } from "../components/Term.tsx";
import { PARTS } from "./catalog.ts";
import { SCENES } from "./scenes.ts";
import type { Part } from "./part.ts";
import type { Scene } from "./scene.ts";

export type GaugeGroup = "concept" | "fault" | "cell" | "part";

/** A row of the gauge: one thing, and the visuals that show it. */
export interface GaugeRow {
  readonly group: GaugeGroup;
  readonly id: string;
  /** the ids of the parts or of the scenes that show it. An empty list is a gap */
  readonly shownBy: readonly string[];
}

/** What the gauge reads. A test gives its own catalog. */
export interface GaugeInput {
  readonly parts: readonly Part[];
  readonly scenes: readonly Scene[];
  readonly concepts: readonly string[];
  readonly faults: ReadonlyMap<string, readonly string[]>;
  readonly cells: ReadonlyMap<string, readonly string[]>;
}

/** This function gives the rows of the gauge. */
export const gaugeRows = ({ parts, scenes, concepts, faults, cells }: GaugeInput): GaugeRow[] => [
  ...concepts.map((id): GaugeRow => ({ group: "concept", id, shownBy: parts.filter((part) => part.terms?.some((term) => term === id)).map((part) => part.id) })),
  ...[...faults].map(([id, shownBy]): GaugeRow => ({ group: "fault", id, shownBy })),
  ...[...cells].map(([id, shownBy]): GaugeRow => ({ group: "cell", id, shownBy })),
  ...parts.map((part): GaugeRow => ({ group: "part", id: part.id, shownBy: scenes.filter((scene) => scene.nodes.some((node) => node.part === part.id)).map((scene) => scene.id) })),
];

/** The words of each group, for a reader. */
export const GAUGE_NAMES: Readonly<Record<GaugeGroup, string>> = { concept: "Concepts of the glossary", fault: "Faults of the labs", cell: "Cells", part: "Parts in a scene" };

/** This function gives the count of the rows of each group, and the count with a visual. A group with no row is not in the list. */
export const gaugeTotals = (rows: readonly GaugeRow[]): Array<{ readonly group: GaugeGroup; readonly shown: number; readonly all: number }> =>
  (Object.keys(GAUGE_NAMES) as GaugeGroup[]).flatMap((group) => {
    const own = rows.filter((row) => row.group === group);
    return own.length === 0 ? [] : [{ group, shown: own.filter((row) => row.shownBy.length > 0).length, all: own.length }];
  });

/** This function gives one reason to many gaps of one group. */
const because = (group: GaugeGroup, reason: string, ids: readonly string[]): Record<string, string> => Object.fromEntries(ids.map((id) => [`${group} ${id}`, reason]));

/** The gaps that are known, each with its reason, by `group id`. */
export const KNOWN_GAPS: Readonly<Record<string, string>> = {
  ...because("concept", "The parts of the network stack are the next step of the atlas.", [
    "conntrack",
    "NAT",
    "kube-proxy",
    "iptables",
    "ipvs",
    "nftables",
    "ip_local_port_range",
    "EADDRNOTAVAIL",
    "TIME_WAIT",
    "tcp_tw_reuse",
    "LAST_ACK",
    "backlog",
    "somaxconn",
    "tcp_syn_retries",
    "tcp_synack_retries",
    "tcp_abort_on_overflow",
    "SYN-ACK",
    "challenge ACK",
    "SYN cookie",
  ]),
  ...because("concept", "The dataplanes of Kubernetes come with the virtual paths.", ["Cilium", "readiness probe", "kubelet", "EndpointSlice"]),
  ...because("concept", "The page of the memory of a process shows it. The atlas gets the part with the path in the host.", ["cgroup", "page cache", "reclaim", "memory.high", "memory.max", "memory.pressure", "OOM killer", "oom_score_adj"]),
};

/** This function compares the gaps of the rows with a list of known gaps. */
export const gaugeProblems = (rows: readonly GaugeRow[], known: Readonly<Record<string, string>>): string[] => {
  const gaps = new Set(rows.filter((row) => row.shownBy.length === 0).map((row) => `${row.group} ${row.id}`));
  return [...[...gaps].filter((gap) => known[gap] === undefined).map((gap) => `${gap} has no visual`), ...Object.keys(known).filter((gap) => !gaps.has(gap)).map((gap) => `${gap} is not a gap now: remove it from KNOWN_GAPS`)];
};

/** The input of the gauge of the site. */
export const GAUGE: GaugeInput = { parts: PARTS, scenes: SCENES, concepts: Object.keys(TERMS), faults: new Map(), cells: new Map() };
