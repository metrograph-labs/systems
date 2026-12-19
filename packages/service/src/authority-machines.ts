// The machines of the entry `/authority` as `mark1russell7.machine/1` documents of the algebra. The documents are
// the specification, and `openAuthority` and `grantInbox` implement them. A test records the transitions of the runtime and
// replays them against each document, thus the code and the documents cannot disagree.

import type { Machine, TransitionDef } from "@mark1russell7/algebra";

const SOURCE = [{ ref: "packages/service/src/authority.ts (the runtime implements this document)", rung: "implemented" as const }];
const t = (id: string, from: string | readonly string[], on: string, to: string, extra: Partial<TransitionDef> = {}): TransitionDef => ({
  id,
  from,
  on,
  to,
  ...extra,
});

/**
 * One process of the arbiter of a lease. The process writes the split of the lease only while it holds the newest epoch
 * of the log. A start or a promote takes the next epoch. A refusal that shows a newer epoch fences the process.
 */
export const AUTHORITY_WRITER_MACHINE: Machine = {
  format: "mark1russell7.machine/1",
  id: "service.machine.authority-writer",
  title: "A process of the arbiter of a lease",
  layer: "self",
  version: "0.1.0",
  sources: SOURCE,
  states: {
    idle: { initial: true, note: "the process holds no epoch" },
    writing: { note: "the process holds the newest epoch of the log, thus it is the one writer" },
    fenced: { note: "another process took a newer epoch, and the log refuses each write of this process" },
  },
  events: {
    start: { kind: "local", note: "the process takes the next epoch: the first start or a restart" },
    promote: { kind: "local", note: "a person promotes the process: it takes the next epoch" },
    grant: { kind: "local", note: "the log keeps a grant of this process" },
    fence: { kind: "local", note: "the log refuses a write, because it has a newer epoch" },
  },
  knobs: {},
  timers: {},
  transitions: [
    t("start", ["idle", "writing", "fenced"], "start", "writing", { guard: "local: the process is at; dedicated: the log has no writer or this writer" }),
    t("promote", ["idle", "writing", "fenced"], "promote", "writing", { guard: "dedicated: the process is the primary or a standby" }),
    t("grant", "writing", "grant", "writing", { guard: "the epoch of the process is the newest epoch, and the children fit" }),
    t("fence", ["idle", "writing"], "fence", "fenced"),
  ],
};

/**
 * The holder of a child lease. It keeps the newest grant from the arbiter of its parent, by the epoch and then by the
 * position in the log. An older grant, a copy or a late grant of a fenced writer changes nothing. When the parent is
 * silent, the holder keeps its grant.
 */
export const AUTHORITY_HOLDER_MACHINE: Machine = {
  format: "mark1russell7.machine/1",
  id: "service.machine.authority-holder",
  title: "The holder of a child lease",
  layer: "self",
  version: "0.1.0",
  sources: SOURCE,
  states: {
    waiting: { initial: true, note: "no grant yet" },
    held: { note: "the holder keeps the newest grant" },
  },
  events: { grant: { kind: "local", note: "a grant that is newer than the grant that the holder keeps" } },
  knobs: {},
  timers: {},
  transitions: [t("first", "waiting", "grant", "held"), t("newer", "held", "grant", "held", { guard: "(epoch, position) is more than the kept grant" })],
};

/**
 * A box, as one process of the arbiter sees it. A box is a child lease that the arbiter grants. A silent box stays silent
 * until a reading arrives. A box in each state keeps its last grant.
 */
export const AUTHORITY_BOX_MACHINE: Machine = {
  format: "mark1russell7.machine/1",
  id: "service.machine.authority-box",
  title: "A box that the arbiter of a lease grants",
  layer: "self",
  version: "0.1.0",
  sources: SOURCE,
  states: {
    frozen: { initial: true, note: "the arbiter refuses grants: the box keeps its grant and does not grow" },
    live: { note: "the process reads the box, and the arbiter gives it grants" },
    silent: { note: "no reading for 3 intervals: the box keeps its grant, and its share does not go back" },
  },
  events: {
    accept: { kind: "local", note: "the process takes an epoch, or the log keeps a grant for the box" },
    refuse: { kind: "local", note: "the arbiter refuses a grant for the box, or the process loses its epoch" },
    reading: { kind: "rx", note: "a reading of the box arrives" },
    silence: { kind: "timer", note: "3 intervals with no reading. The process finds it when it reads the state, not on a timer of its own" },
  },
  knobs: { interval: { key: "interval", scope: "arbiter", unit: "ms", default: null } },
  timers: { silence: { duration: { expr: "3 * interval", unit: "ms" }, arms: ["reading"], cancels: ["reading"], fires: "silence" } },
  transitions: [
    t("thaw", "frozen", "accept", "live"),
    t("freeze", "live", "refuse", "frozen"),
    t("lose", ["live", "frozen"], "silence", "silent", { timer: "silence" }),
    t("find-live", "silent", "reading", "live", { guard: "the process holds the newest epoch, and the log refused no grant for the box after its last grant" }),
    t("find-frozen", "silent", "reading", "frozen", { guard: "the arbiter refuses grants" }),
  ],
};

/** The machines of the entry, by name. */
export const AUTHORITY_MACHINES: { readonly writer: Machine; readonly holder: Machine; readonly box: Machine } = {
  writer: AUTHORITY_WRITER_MACHINE,
  holder: AUTHORITY_HOLDER_MACHINE,
  box: AUTHORITY_BOX_MACHINE,
};
