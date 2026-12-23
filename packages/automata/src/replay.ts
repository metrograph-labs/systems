// @mark1russell7/automata/replay: the replay of a trace against a machine document. A machine of
// any name, with its own states and events, replays here. The entry does not import zod. Thus
// a client in a browser can replay its own transitions.

import type { Machine } from "./machine.ts";
import { arr, fromStates } from "./states.ts";

/**
 * A transition is one change of state that a running machine reports. A lifecycle event of
 * `@mark1russell7/service` is a transition, and so is a report of any other machine.
 */
export interface Transition {
  /** This name identifies the machine that reported. Each program names its own machines. */
  readonly machine?: string | undefined;
  /** This name identifies one machine among others of its kind: a connection, a check. */
  readonly instance: string;
  readonly from: string;
  readonly on: string;
  readonly to: string;
  /** This time is when the transition occurred, in milliseconds. The replay does not read it. */
  readonly at?: number | undefined;
}

/** These are the parts of a machine document that a replay reads. */
export type Replayable = Pick<Machine, "id" | "states" | "transitions">;

/** These options tell which transitions of a trace replay. */
export interface ReplayOptions {
  /** Only the transitions of this machine replay. Without it, each transition of the trace replays. */
  readonly machine?: string | undefined;
}

/**
 * This function replays a trace against a machine document, and it gives each disagreement:
 * - Each instance starts in the state that its first transition leaves.
 * - Each transition must leave the state where the replay of its instance is, and that state must be in the document.
 * - The document must have a transition from that state, on that event, to that state. The state "*" is each state that is not final.
 */
export const replay = (doc: Replayable, transitions: readonly Transition[], options: ReplayOptions = {}): string[] => {
  const problems: string[] = [];
  const at = new Map<string, string>();
  for (const event of transitions) {
    if (options.machine !== undefined && event.machine !== options.machine) continue;
    const where = at.get(event.instance) ?? event.from;
    if (doc.states[where] === undefined) problems.push(`${event.instance}: the state ${where} is not in ${doc.id}`);
    if (event.from !== where)
      problems.push(`${event.instance}: the runtime left ${event.from} on ${event.on}, but the replay is in ${where}`);
    const allowed = doc.transitions.some(
      (each) => fromStates(doc, each.from).includes(event.from) && arr(each.on).includes(event.on) && each.to === event.to,
    );
    if (!allowed) problems.push(`${event.instance}: ${doc.id} has no transition from ${event.from} on ${event.on} to ${event.to}`);
    at.set(event.instance, event.to);
  }
  return problems;
};

/** These options make a recorder of the trace of one running machine. */
export interface TraceOptions {
  /** This name identifies one machine among others of its kind. */
  readonly instance: string;
  /** This name identifies the machine. Each transition of the trace has it. */
  readonly machine?: string | undefined;
  /** This map gives the state of each runtime value: the `states` of one view of `observe` in a document. A value with no state stays as it is. */
  readonly view: Readonly<Record<string, string>>;
  /** This value is the runtime value at the start of the trace. */
  readonly start: string;
  /** This function gives the time of an event, in milliseconds. */
  readonly now?: (() => number) | undefined;
  /** This function starts its argument at the end of the current task. The default is `queueMicrotask`. */
  readonly defer?: ((run: () => void) => void) | undefined;
}

/** This text is the event of a transition that no event of its task caused. */
export const NO_EVENT = "(no event)";

/**
 * A trace recorder makes the transitions of a running machine. It reads two kinds of records: the
 * events of the machine and the changes of its runtime value.
 */
export interface TraceRecorder {
  /**
   * This method records an event. The kind `emit` (the default) is an event that the runtime emits after it sets its state.
   * The kind `cause` comes before the runtime acts: a call of the application, or a frame before the runtime reads it.
   */
  event(on: string, kind?: EventKind): void;
  /** This method records a new runtime value. A value with the same state as the last value changes nothing. */
  change(value: string): void;
  /** This method gives the transitions of the trace, in order. It ends the current task first. */
  transitions(): readonly Transition[];
}

/** The kind of an event: `emit` comes after the change that it tells, and `cause` comes before the changes that it causes. */
export type EventKind = "emit" | "cause";

type Entry = { readonly kind: "event"; readonly on: string; readonly at: number | undefined; readonly cause: boolean } | { readonly kind: "change"; readonly state: string };

/**
 * This function makes a trace recorder. The records of one task (the synchronous run until the next
 * microtask) give the transitions of that task. In a task, the last change before an `emit` event goes
 * to that event. A runtime usually sets its state and then emits the event. An
 * event of the kind `cause` gets only the changes after it. Each other change goes to the event before
 * it, and a change before the first event goes to the first event. A task with changes and no event
 * gives one transition on `NO_EVENT`, which a replay refuses.
 */
export const recordTrace = (options: TraceOptions): TraceRecorder => {
  const stateOf = (value: string): string => options.view[value] ?? value;
  const defer = options.defer ?? queueMicrotask;
  const out: Transition[] = [];
  let state = stateOf(options.start);
  let latest = state;
  let task: Entry[] = [];
  const close = (): void => {
    if (task.length === 0) return;
    const entries = task;
    task = [];
    const events = entries.flatMap((entry, index) => (entry.kind === "event" ? [{ entry, index }] : []));
    const base = { ...(options.machine === undefined ? {} : { machine: options.machine }), instance: options.instance };
    if (events.length === 0) {
      out.push({ ...base, from: state, on: NO_EVENT, to: latest });
      state = latest;
      return;
    }
    // Event k owns the entries from starts[k] up to starts[k + 1]: the changes after it, and the change just before an emit.
    const starts = events.map(({ entry, index }, k) => (k === 0 ? 0 : entry.kind === "event" && !entry.cause && entries[index - 1]?.kind === "change" ? index - 1 : index));
    events.forEach(({ entry }, k) => {
      if (entry.kind !== "event") return;
      const end = k + 1 < events.length ? starts[k + 1]! : entries.length;
      let to = state;
      for (const each of entries.slice(starts[k], end)) if (each.kind === "change") to = each.state;
      out.push({ ...base, from: state, on: entry.on, to, ...(entry.at === undefined ? {} : { at: entry.at }) });
      state = to;
    });
  };
  const open = (entry: Entry): void => {
    if (task.length === 0) defer(close);
    task.push(entry);
  };
  return {
    event: (on, kind = "emit") => open({ kind: "event", on, at: options.now?.(), cause: kind === "cause" }),
    change: (value) => {
      const next = stateOf(value);
      if (next === latest) return;
      latest = next;
      open({ kind: "change", state: next });
    },
    transitions: () => {
      close();
      return [...out];
    },
  };
};

/**
 * This function watches fields of an object. Each write of a field sends to `changed` the value of
 * the fields, joined by a space. A field whose value is `false`, `undefined` or `null` is not in the
 * value. A field whose value is `true` gives its own name. The function gives the value of the fields
 * at the time of the call.
 */
export const watchFields = (target: object, fields: readonly string[], changed: (value: string) => void): string => {
  const values = new Map<string, unknown>();
  const valueOf = (): string =>
    fields
      .flatMap((field) => {
        const value = values.get(field);
        if (value === true) return [field];
        return value === false || value === undefined || value === null ? [] : [String(value)];
      })
      .join(" ");
  for (const field of fields) {
    values.set(field, (target as Record<string, unknown>)[field]);
    Object.defineProperty(target, field, {
      configurable: true,
      enumerable: true,
      get: () => values.get(field),
      set: (value: unknown) => {
        values.set(field, value);
        changed(valueOf());
      },
    });
  }
  return valueOf();
};
