/**
 * The adapter of a real broker for the lab of the memory shares (SYS-169). The broker is the pair of modules
 * `room-shares.ts` (the host) and `room-grant.ts` (a box) of `mark1russell7/headroom`. That repository is public, and it
 * has no npm package, thus the adapter loads the two modules from a folder. They import no package.
 *
 * The modules decide each order, each count and each limit. The adapter adds only the parts that the daemons have around them:
 *
 * - The policy of the host is `fairShares` of the lab. The broker has no policy of its own: a person or a program sets the limits.
 * - The host answers a report, and it sends nothing without one. The answer has the last order of the box.
 * - A box applies no answer that is later than the limit of its call.
 *
 * `broken` names the rules that a box does not follow. The lab must fail such a pair.
 */
import type { DownFrame, ShareBrokers } from "@mark1russell7/harness/shares";
import { fairShares } from "@mark1russell7/harness/shares";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** The number of an order. */
interface OrderNumber {
  readonly epoch: number;
  readonly seq: number;
}

/** An order of the host to a box. */
interface RoomOrder {
  readonly box: string;
  readonly number: OrderNumber;
  readonly limitMb: number;
}

/** The state of a box. `limitMb` is above `targetMb` only during a shrink. */
interface RoomState {
  readonly number: OrderNumber | null;
  readonly targetMb: number;
  readonly limitMb: number;
}

/** The report of a box. The adapter does not read it. */
interface RoomReport {
  readonly box: string;
}

/** The shares of the host. `countedMb` is the most memory that a box can have. */
interface RoomShares {
  expect(box: string, sizeMb: number): { readonly ok: boolean };
  limit(box: string, limitMb: number): { readonly ok: boolean };
  report(report: RoomReport, now: number): { readonly verdict: string };
  order(box: string): RoomOrder | null;
  view(): { readonly freeMb: number; readonly boxes: ReadonlyArray<{ readonly box: string; readonly targetMb: number; readonly countedMb: number }> };
}

/** The parts of the two modules that the adapter uses. */
export interface RoomModules {
  readonly RoomShares: new (options: { readonly memoryMb: number; readonly epoch: number; readonly store: string }) => RoomShares;
  readonly attachedRoom: (parent: string, box: string, attach: string, heldMb: number) => RoomState;
  readonly applyRoomOrder: (state: RoomState, order: RoomOrder, heldMb: number) => { readonly state: RoomState };
  readonly settleRoom: (state: RoomState, heldMb: number) => RoomState;
  readonly roomReport: (state: RoomState, heldMb: number) => RoomReport;
}

/** This function loads the two modules from the source folder of the core package. */
export const loadRooms = async (folder: string): Promise<RoomModules> => {
  const [shares, grant] = await Promise.all(["room-shares.ts", "room-grant.ts"].map((file) => import(pathToFileURL(join(folder, file)).href) as Promise<Partial<RoomModules>>));
  const modules = { ...shares, ...grant };
  for (const name of ["RoomShares", "attachedRoom", "applyRoomOrder", "settleRoom", "roomReport"] as const) {
    if (typeof modules[name] !== "function") throw new Error(`the folder ${folder} has no function ${name}`);
  }
  return modules as RoomModules;
};

/** These names are the rules of a box that a test can break. `silence`: no growth with no word. `call`: no answer after the limit of the call. */
export type RoomRule = "silence" | "call";

/** The frames of the adapter: the real report and the real order go with them. */
type ReportFrame = { readonly report?: RoomReport };
type OrderFrame = DownFrame & { readonly order?: RoomOrder };

/** This function gives the brokers for the lab. */
export const roomBrokers = (rooms: RoomModules, broken: readonly RoomRule[] = []): ShareBrokers => ({
  host: (topology) => {
    const shares = new rooms.RoomShares({ memoryMb: topology.memory, epoch: 1, store: "lab" });
    // a box counts at the limit of its start, and it can grow to its full size after that
    for (const { name, floor, most } of topology.children) {
      if (!shares.expect(name, floor).ok || !shares.expect(name, most).ok) throw new Error(`the host refuses the box ${name}`);
    }
    const heard = new Map<string, { readonly seq: number; readonly want: number }>();
    const calls = new Set<string>();
    return {
      receive: (frame, at) => {
        const { report } = frame as ReportFrame;
        if (report === undefined) throw new Error("the frame has no report");
        shares.report(report, at);
        calls.add(frame.child);
        if (frame.seq > (heard.get(frame.child)?.seq ?? 0)) heard.set(frame.child, { seq: frame.seq, want: frame.want });
      },
      tick: () => {
        const wanted = fairShares(topology.memory, topology.children.map(({ name, floor }) => ({ floor, want: heard.get(name)?.want ?? 0 })));
        const wants = topology.children.map(({ name }, index) => ({ name, want: wanted[index]! }));
        const boxOf = (name: string) => shares.view().boxes.find((each) => each.box === name)!;
        for (const { name, want } of wants) if (want < boxOf(name).targetMb) shares.limit(name, want);
        for (const { name, want } of wants) {
          const box = boxOf(name);
          const limit = Math.min(want, box.countedMb + shares.view().freeMb);
          if (limit > box.targetMb) shares.limit(name, limit);
        }
        const answers = [...calls].flatMap((name): OrderFrame[] => {
          const order = shares.order(name);
          const box = boxOf(name);
          return order === null ? [] : [{ kind: order.limitMb < box.countedMb ? "shrink" : "keep", child: name, seq: order.number.seq, limit: order.limitMb, answers: heard.get(name)!.seq, order }];
        });
        calls.clear();
        return answers;
      },
    };
  },
  child: (topology, { name, floor, most }) => {
    let state = rooms.attachedRoom(topology.host, name, `${name}-1`, floor);
    let seq = 0;
    let word = 0;
    const sent = new Map<number, number>();
    return {
      limit: () => state.limitMb,
      room: () => Math.min(state.limitMb, state.targetMb),
      receive: (frame, at) => {
        const { order } = frame as OrderFrame;
        if (order === undefined) throw new Error("the frame has no order");
        const asked = sent.get(frame.answers);
        if (!broken.includes("call") && (asked === undefined || at - asked > topology.silence)) return;
        word = Math.max(word, asked ?? 0);
        // the jobs that started after the last tick are not known here, thus a shrink waits for the next tick
        state = rooms.applyRoomOrder(state, order, state.limitMb).state;
      },
      tick: (at, used, want) => {
        state = rooms.settleRoom(state, used);
        if (broken.includes("silence") && at - word > topology.silence) state = { ...state, targetMb: most, limitMb: most };
        seq += 1;
        sent.set(seq, at);
        for (const [old, time] of sent) if (at - time > topology.silence) sent.delete(old);
        const frame = { kind: seq === 1 ? ("attach" as const) : ("report" as const), child: name, seq, applied: state.number?.seq ?? 0, limit: state.limitMb, used, want };
        return [{ ...frame, report: rooms.roomReport(state, used) }];
      },
    };
  },
});
