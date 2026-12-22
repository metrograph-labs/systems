// The rig of the tests of the diagnosis port (SYS-139): a loop on the fake clock with a port, and its records and events.

import type { Action, DiagnosisEvent, DiagnosisOptions, DiagnosisPort, DiagnosisRecord, Failure, LoopSource, PortOptions, Verdict } from "./diagnosis.ts";
import { diagnosed, diagnosis } from "./diagnosis.ts";
import type { Case, Rig, Script } from "./loop-rig.ts";
import { HORIZON, ms, rig, s } from "./loop-rig.ts";
import type { Scope } from "./scope.ts";
import { rootScope } from "./scope.ts";
import { fakeClock, seeded } from "./testing.ts";

export const FLOOR = 0.6;
export const OPTIONS: PortOptions = {
  floors: { retry: FLOOR, "back-off": FLOOR, "change-path": FLOOR, "change-copy": FLOOR, "wait-network": FLOOR, stop: FLOOR },
  park: s(60),
  probe: { every: ms(100), spread: ms(0) },
  budget: { time: ms(50), probes: 3, bytes: 1000 },
};

export const verdictOf = (action: Action, patch: Partial<Verdict> = {}): Verdict => ({ cause: "tcp.refused", confidence: 0.9, action, until: 0, facts: ["port 443 refused"], ...patch });

/** A port that gives one verdict for each failure, on one key. */
export const portOf = (diagnose: DiagnosisPort["diagnose"], key: DiagnosisPort["key"] = () => "k"): DiagnosisPort => ({ key, diagnose, recovered: () => Promise.resolve(true) });

export interface Told {
  readonly rig: Rig;
  readonly records: DiagnosisRecord[];
  readonly events: DiagnosisEvent[];
}

/** A loop with a port. Its records tell what the runner did. */
export const loopWith = (one: Pick<Case, "schedule"> & { readonly script: Parameters<typeof rig>[1]; readonly seed?: number }, port: DiagnosisPort, source: Partial<LoopSource> = {}, options: Partial<DiagnosisOptions> = {}): Told => {
  const records: DiagnosisRecord[] = [];
  const events: DiagnosisEvent[] = [];
  const made = rig(one.schedule, one.script, {
    random: seeded(one.seed ?? 7),
    recovery: (clock) =>
      diagnosed(diagnosis(port, { ...OPTIONS, clock, record: (record) => records.push(record), event: (event) => events.push(event), ...options }), { kind: "call", name: "api", ...source }),
  });
  return { rig: made, records, events };
};

export const scriptOf = (one: Case): ((round: number) => Script) => (round) => one.scripts[(round - 1) % one.scripts.length]!;

/** This function operates a loop up to its stop and one more horizon, and gives its trace. */
export const traceOf = async (made: Rig, stopAt: number): Promise<unknown> => {
  made.handle.start();
  await made.fake.advance(stopAt);
  void made.handle.stop().catch(() => undefined);
  await made.fake.advance(HORIZON);
  const { records, transitions, calls } = made;
  return JSON.parse(JSON.stringify({ records, transitions, calls }));
};

export const bare = (one: Case): Rig => rig(one.schedule, scriptOf(one), { random: seeded(one.seed) });

export const SCOPE: Scope = rootScope({ name: "test", clock: fakeClock() });
export const failureOf = (patch: Partial<Failure> = {}): Failure => ({
  source: { kind: "call", name: "api" },
  target: { scheme: "https", host: "api.example", port: 443 },
  cause: "connect ECONNREFUSED",
  code: "ECONNREFUSED",
  timedOut: false,
  took: ms(3),
  sequence: 1,
  scope: SCOPE,
  ...patch,
});
