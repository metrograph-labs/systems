// @mark1russell7/algebra/clock: the clock of a runtime, a fake clock for tests, and civil time. It imports
// nothing: no `node:` module, no zod and no other package. Thus a client in a browser can use it.
// The service gives this clock again as @mark1russell7/service/clock.

/**
 * This function stops a timer that `Clock.after` started. A second use does nothing. A clock of
 * the platform also gives `unref`: after it, the timer does not keep a Node process alive.
 */
export type Cancel = (() => void) & { readonly unref?: (() => void) | undefined };

/**
 * A clock gives the monotonic time in milliseconds, and it starts a function after a delay. The
 * runtime reads time only through a clock. Thus a test can give a fake clock, and the timing of
 * the runtime is then exact and repeatable.
 */
export interface Clock {
  /**
   * This mark tells the time of `now()`. A clock gives the monotonic time, thus the mark is
   * `"monotonic"` or absent. A `WallClock` has the mark `"wall"`, thus it is not a `Clock`.
   */
  readonly time?: "monotonic" | undefined;
  /** This method gives the monotonic time, in milliseconds. A step of the wall clock does not move it. */
  now(): number;
  /** This method starts `run` after `ms` milliseconds, and gives the function that stops it. */
  after(ms: number, run: () => void): Cancel;
}

/**
 * A wall clock gives the instant: the time in milliseconds from 1970-01-01T00:00:00Z, as `Date.now()`
 * gives it. Civil time, a calendar and a time that another computer sends need the instant. A step
 * of the wall clock moves `now()`, also back. Each timer waits on the monotonic time, thus a step
 * does not move a timer. The mark `"wall"` keeps the two clocks apart: a function that needs the
 * monotonic time does not get a wall clock, and the reverse.
 */
export interface WallClock {
  readonly time: "wall";
  /** This method gives the instant, in milliseconds from the epoch. A step of the wall clock moves it. */
  now(): number;
  /** This method starts `run` after `ms` milliseconds of monotonic time, and gives the function that stops it. */
  after(ms: number, run: () => void): Cancel;
}

/**
 * These options make a clock of the platform. With a speed or a start, the clock is scaled: it
 * counts from its start on the monotonic time of the platform, `speed` times faster. Thus a test
 * runs a long schedule in a short real time, on the real timers.
 */
export interface PlatformClockOptions {
  /** True makes each timer not keep a Node process alive. The default is false, as with `setTimeout`. */
  readonly unref?: boolean | undefined;
  /**
   * The milliseconds of the clock in one real millisecond: a finite number above 0. The default is 1.
   * At the speed 60, `now()` moves 60 ms in each real millisecond, and a timer of 60 s ends after 1
   * real second. A speed below 1 gives a slow clock.
   */
  readonly speed?: number | undefined;
  /**
   * The time of `now()` when the clock is made, in milliseconds: a finite number. A wall clock reads
   * it as an instant. The default is the time of the platform at that moment.
   */
  readonly start?: number | undefined;
}

/** This function gives the monotonic time: `performance.now()`, or `Date.now()` on a platform without `performance`. */
const monotonic = (): number => {
  const performance = (globalThis as { performance?: { now(): number } }).performance;
  return performance === undefined ? Date.now() : performance.now();
};

/** This delay is the longest that `setTimeout` takes, in milliseconds. A longer delay starts the function after 1 ms. */
const LONGEST_DELAY = 0x7fffffff;

/** This function gives the speed of the options. It throws a `RangeError` for a bad speed or a bad start. */
const speedOf = (options: PlatformClockOptions): number => {
  const speed = options.speed ?? 1;
  if (typeof speed !== "number" || !Number.isFinite(speed) || speed <= 0) throw new RangeError(`The speed ${String(speed)} is not a finite number above 0.`);
  const start = options.start;
  if (start !== undefined && (typeof start !== "number" || !Number.isFinite(start))) throw new RangeError(`The start ${String(start)} is not a finite number.`);
  return speed;
};

/**
 * This function makes the timers of a clock of the platform. A timer of `ms` milliseconds on the
 * clock waits `ms / speed` real milliseconds, in steps when `setTimeout` does not take that delay.
 * With `now`, the timer reads the clock when the platform starts it. When the clock is before the
 * due time, the timer waits again for the rest. Thus `run` reads its due time or a later time.
 */
const timersOf =
  (unrefAll: boolean, speed: number, now?: () => number): Clock["after"] =>
  (ms, run) => {
    let unrefed = unrefAll;
    const due = now === undefined ? 0 : now() + Math.max(0, ms);
    const fire = (): void => {
      const early = now === undefined ? 0 : due - now();
      if (early > 0) timer = arm(early / speed);
      else run();
    };
    const arm = (left: number): ReturnType<typeof setTimeout> => {
      const step =
        left > LONGEST_DELAY ? setTimeout(() => (timer = arm(left - LONGEST_DELAY)), LONGEST_DELAY) : setTimeout(fire, Math.max(0, left));
      if (unrefed) (step as { unref?: () => void }).unref?.();
      return step;
    };
    let timer = arm(ms / speed);
    const unref = (): void => {
      unrefed = true;
      (timer as { unref?: () => void }).unref?.();
    };
    return Object.assign(() => clearTimeout(timer), { unref });
  };

/**
 * This function makes a clock of the platform: `performance.now()` and `setTimeout`. Each cancel
 * that it gives also has `unref`. A delay longer than `setTimeout` takes waits in steps.
 *
 * The rule of `unref`: each timer keeps a Node process alive, as `setTimeout` does. Thus a process
 * does not end in a wait that a caller awaits. A hang shows, but a silent exit with lost work does not.
 *
 * The owner of a timer uses its `unref` only when a socket, a child process or another hold keeps the
 * process alive. An example is the heartbeat of a connection. Each other timer stays referenced, a
 * ticker too: its caller stops it. The option `unref` makes each timer of the clock an exception.
 *
 * With a speed or a start, `now()` is the start plus the monotonic time since the call, times the
 * speed. A scaled clock reads `performance.now()` at each timer. Thus the fake timers of a test
 * also fake `performance`, else its timers wait again and again.
 *
 * @throws {RangeError} for a speed that is not a finite number above 0, and for a start that is not finite.
 */
export const platformClock = (options: PlatformClockOptions = {}): Clock => {
  const speed = speedOf(options);
  const unref = options.unref === true;
  if (speed === 1 && options.start === undefined) return { now: monotonic, after: timersOf(unref, 1) };
  const origin = monotonic();
  const start = options.start ?? origin;
  const now = (): number => start + (monotonic() - origin) * speed;
  return { now, after: timersOf(unref, speed, now) };
};

/**
 * This clock reads `performance.now()` and uses `setTimeout`. It is `platformClock()`, thus its
 * timers keep a Node process alive, as `setTimeout` does. A process does not end in a wait that a
 * caller awaits, for example a retry.
 *
 * The owner of a timer uses its `unref` only when a socket, a child process or another hold keeps the
 * process alive. Each other timer stays referenced: its caller stops it. A timer that is not stopped
 * delays the exit, and that delay shows.
 *
 * Before algebra 0.9.0, the timers of this clock did not keep the process alive. A process then ended
 * with the code 0 in a wait, and lost its work.
 */
export const realClock: Clock = /* @__PURE__ */ platformClock();

/**
 * This function gives a clock with the time of `clock`. Its timers do not keep a Node process alive:
 * each timer uses the `unref` of its cancel. The owner of a part gives it to the part only
 * when a socket, a child process or another hold keeps the process alive. An example is the
 * heartbeat of a connection. A wall clock stays a wall clock. The timers of a fake clock have no
 * `unref`, thus they do not change.
 */
export function unrefClock(clock: Clock): Clock;
export function unrefClock(clock: WallClock): WallClock;
export function unrefClock(clock: Clock | WallClock): Clock | WallClock {
  const after = (ms: number, run: () => void): Cancel => {
    const cancel = clock.after(ms, run);
    cancel.unref?.();
    return cancel;
  };
  const now = (): number => clock.now();
  return clock.time === "wall" ? { time: "wall", now, after } : { now, after };
}

/**
 * This function makes the wall clock of the platform: `Date.now()`, and the timers of
 * `platformClock`. The options are the options of `platformClock`.
 *
 * With a speed or a start, `now()` is the start plus the monotonic time since the call, times the
 * speed. It gives whole milliseconds, as `Date.now()` does. The default start is `Date.now()`.
 * A step of the wall clock of the platform does not move a scaled clock.
 *
 * @throws {RangeError} for a speed that is not a finite number above 0, and for a start that is not finite.
 */
export const wallClock = (options: PlatformClockOptions = {}): WallClock => {
  const speed = speedOf(options);
  const unref = options.unref === true;
  if (speed === 1 && options.start === undefined) return { time: "wall", now: () => Date.now(), after: timersOf(unref, 1) };
  const origin = monotonic();
  const start = options.start ?? Date.now();
  const now = (): number => Math.floor(start + (monotonic() - origin) * speed);
  return { time: "wall", now, after: timersOf(unref, speed, now) };
};

/**
 * This function gives a promise that resolves after `ms` milliseconds on the clock. When the signal
 * aborts, the promise stops its timer and rejects with the reason of the signal. A signal that
 * aborted before the call rejects at once, and starts no timer. Each end removes the listener from
 * the signal. A timer of `realClock` keeps a Node process alive until the delay ends. The clock is
 * a `Clock` or a `WallClock`: the function uses only its timers, and each timer of the two waits
 * on the monotonic time.
 */
export const delay = (clock: Pick<Clock, "after">, ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason);
      return;
    }
    const abort = (): void => {
      cancel();
      reject(signal?.reason);
    };
    const cancel = clock.after(ms, () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    });
    signal?.addEventListener("abort", abort, { once: true });
  });

/** A fake clock moves only when a test tells it to. */
export interface FakeClock extends Clock {
  /** This method moves the clock forward by `ms`, and it starts each timer that comes due, in sequence. */
  advance(ms: number): Promise<void>;
  /**
   * This method moves the clock forward by `ms` and starts no timer, as a blocked event loop does.
   * The next `advance` then starts each timer that came due during the block, late.
   */
  block(ms: number): void;
  /** This count is the number of timers that are not stopped and not called. */
  readonly pending: number;
}

/**
 * The clock of `fakeClock`: a fake clock that also moves in one synchronous step. A wrapper of a
 * `FakeClock` keeps the type `FakeClock`, thus this interface adds `tick` and the old type stays.
 */
export interface SyncFakeClock extends FakeClock {
  /**
   * This method moves the clock forward by `ms`. It starts each timer that comes due, in sequence,
   * with no turn of the promises between two timers. A model test with synchronous steps uses it. A
   * timer whose work waits on a promise needs `advance`.
   */
  tick(ms: number): void;
}

/** This function lets the promises that are ready continue, before the clock moves again. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 64; turn += 1) await Promise.resolve();
};

/** This function makes a fake clock. Its time starts at `start` milliseconds. */
export const fakeClock = (start = 0): SyncFakeClock => {
  let now = start;
  let sequence = 0;
  const timers: Array<{ at: number; order: number; run: () => void; live: boolean }> = [];
  const due = (end: number) => {
    let best: (typeof timers)[number] | undefined;
    for (const timer of timers)
      if (timer.live && timer.at <= end && (best === undefined || timer.at < best.at || (timer.at === best.at && timer.order < best.order)))
        best = timer;
    return best;
  };
  const prune = (): void => {
    for (let at = timers.length - 1; at >= 0; at -= 1) if (!timers[at]!.live) timers.splice(at, 1);
  };
  return {
    now: () => now,
    after(ms, run): Cancel {
      const timer = { at: now + Math.max(0, ms), order: sequence++, run, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    async advance(ms) {
      // a monotonic clock does not go back
      const end = now + Math.max(0, ms);
      await settle();
      for (;;) {
        const timer = due(end);
        if (timer === undefined) break;
        timer.live = false;
        // a timer that came due during a block runs late, at the time of the clock
        now = Math.max(now, timer.at);
        timer.run();
        await settle();
      }
      now = Math.max(now, end);
      prune();
      await settle();
    },
    tick(ms) {
      const end = now + Math.max(0, ms);
      for (;;) {
        const timer = due(end);
        if (timer === undefined) break;
        timer.live = false;
        now = Math.max(now, timer.at);
        timer.run();
      }
      now = Math.max(now, end);
      prune();
    },
    block(ms) {
      now += Math.max(0, ms);
    },
    get pending() {
      return timers.filter((timer) => timer.live).length;
    },
  };
};

/** A fake wall clock moves only when a test tells it to. A test can also step its instant, as a wall clock steps. */
export interface FakeWallClock extends WallClock {
  /** This method moves the instant and the monotonic time forward by `ms`, and it starts each timer that comes due, in sequence. */
  advance(ms: number): Promise<void>;
  /** This method moves the instant and the monotonic time forward by `ms`, and starts no timer, as a blocked event loop does. */
  block(ms: number): void;
  /** This method steps the instant to `instant`, forward or back. The monotonic time does not move, thus no timer comes due. */
  set(instant: number): void;
  /** This count is the number of timers that are not stopped and not called. */
  readonly pending: number;
}

/**
 * This function makes a fake wall clock. Its instant starts at `start`, in milliseconds from the
 * epoch. Its timers are the timers of a `fakeClock`, thus a step of the instant moves no timer.
 *
 * With `monotonic`, the wall clock reads that fake clock and uses its timers. Then the wall clock and
 * the monotonic clock of a test have one queue of timers, and `advance` of either clock moves both.
 * Without it, the wall clock makes its own fake clock.
 */
export const fakeWallClock = (start: number, monotonic?: FakeClock): FakeWallClock => {
  const monotonicTime = monotonic ?? fakeClock(0);
  let offset = start - monotonicTime.now();
  return {
    time: "wall",
    now: () => monotonicTime.now() + offset,
    after: (ms, run) => monotonicTime.after(ms, run),
    advance: (ms) => monotonicTime.advance(ms),
    block(ms) {
      monotonicTime.block(ms);
    },
    set(instant) {
      offset = instant - monotonicTime.now();
    },
    get pending() {
      return monotonicTime.pending;
    },
  };
};

/**
 * A frame clock is a wall clock in frames. A frame starts at a mark. In a frame, the time is the wall
 * time at the mark plus the monotonic time since the mark. Thus the time does not go back in a frame,
 * also when the wall clock steps. At the next mark, `step` gives the change of the wall clock.
 */
export interface FrameClock extends WallClock {
  /**
   * This method gives the step of the wall clock since the last mark, in whole milliseconds. The step is the
   * change of the wall time against the monotonic time. A change of the drift limit or less gives 0. A read
   * does not end the step. Only `mark` ends it.
   */
  step(): number;
  /** This method starts a new frame. The time of the frame is then the wall time again. */
  mark(): void;
}

/** These options make a frame clock. */
export interface FrameClockOptions {
  /**
   * This value is the largest change of the wall clock against the monotonic clock that is a drift, not a
   * step, in milliseconds. The default is `FRAME_DRIFT_LIMIT`.
   */
  readonly driftLimit?: number | undefined;
}

/**
 * This value is the default drift limit of a frame clock, in milliseconds. A slew of NTP changes the wall
 * clock by 0.5 ms in each second at most. Thus a frame of 2000 seconds or less sees no slew as a step.
 */
export const FRAME_DRIFT_LIMIT = 1000;

/** This function tells if a wall clock is a frame clock: a clock that also gives the steps of the wall clock. */
export function isFrameClock(clock: WallClock): clock is FrameClock {
  const frame = clock as Partial<FrameClock>;
  return typeof frame.step === "function" && typeof frame.mark === "function";
}

/**
 * This function makes a frame clock on a wall clock and a monotonic clock. The first frame starts at
 * once. `now()` gives whole milliseconds. The timers are the timers of the wall clock, thus they wait
 * on the monotonic time, and a step does not move them.
 *
 * A runtime marks a frame at the start of each pass. Then each instant of the pass is in one frame,
 * and the runtime reads the step of the wall clock once, before the mark.
 *
 * @throws {RangeError} for a drift limit that is not a finite number of 0 or more.
 */
export function frameClock(wall: WallClock, monotonic: Pick<Clock, "now">, options: FrameClockOptions = {}): FrameClock {
  const limit = options.driftLimit ?? FRAME_DRIFT_LIMIT;
  if (!(Number.isFinite(limit) && limit >= 0)) {
    throw new RangeError(`The drift limit of a frame clock is ${String(limit)}. It must be a finite number of 0 or more.`);
  }
  let wallAt = wall.now();
  let monotonicAt = monotonic.now();
  return {
    time: "wall",
    now: () => wallAt + Math.floor(monotonic.now() - monotonicAt),
    after: (ms, run) => wall.after(ms, run),
    step() {
      const size = Math.round(wall.now() - monotonic.now() - (wallAt - monotonicAt));
      return Math.abs(size) > limit ? size : 0;
    },
    mark() {
      wallAt = wall.now();
      monotonicAt = monotonic.now();
    },
  };
}

// Civil time: the wall-clock time of an instant in a time zone, and windows of local time. A clock
// gives instants, and civil time maps an instant to the time on the wall of a zone. It uses only
// `Intl.DateTimeFormat`, thus this entry still imports nothing.

/**
 * The wall-clock time of an instant in a time zone. An instant is a time in milliseconds from
 * 1970-01-01T00:00:00Z, as `Date.now()` and `WallClock.now()` give. It is not the monotonic time of `Clock.now()`.
 */
export interface LocalTime {
  readonly year: number;
  /** The month, from 1 (January) to 12. */
  readonly month: number;
  /** The day of the month, from 1. */
  readonly day: number;
  /** The hour, from 0 to 23. */
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  /** The day of the week, from 0 (Sunday) to 6 (Saturday). */
  readonly weekday: number;
  /** The offset of the zone from UTC at the instant, in minutes. It is positive east of Greenwich. */
  readonly offset: number;
}

/**
 * A window of local time that occurs on each day, or on some days of the week. The window is
 * data, thus a configuration can hold it.
 *
 * - The start is in the window, and the end is not.
 * - An end before the start crosses midnight. An end equal to the start gives a window of a full day.
 * - In a change of the clock, the window follows the time on the wall. A start or an end in a gap
 *   moves to the end of the gap. Thus a window with its start and its end in one gap does not open.
 * - A local time that occurs two times is in the window two times.
 */
export interface TimeWindow {
  /** The IANA name of the time zone, for example `Europe/Berlin`. */
  readonly zone: string;
  /** The start, a local time `HH:MM` from `00:00` to `23:59`. */
  readonly start: string;
  /** The end, a local time `HH:MM` from `00:00` to `23:59`. */
  readonly end: string;
  /**
   * The days of the week on which the window starts, from 0 (Sunday) to 6. When it is absent, the
   * window starts on each day. A window across midnight continues into the next day.
   */
  readonly days?: readonly number[] | undefined;
}

/** A change of a window: the instant at which it opens or closes. */
export interface WindowBoundary {
  readonly at: number;
  /** True: the window opens at `at`. False: it closes. */
  readonly opens: boolean;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const WEEKDAYS: Readonly<Record<string, number>> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const LOCAL_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * The cache has one format for each good zone name. It keeps no bad name, and it starts again at
 * `ZONE_CACHE_MAX` names. Thus names from configuration input cannot make it grow without a limit.
 */
const ZONE_FORMATS = new Map<string, Intl.DateTimeFormat>();
const ZONE_CACHE_MAX = 512;
/** The longest IANA name has 32 characters. A longer name than this limit is not a zone. */
const ZONE_NAME_MAX = 100;

const zoneFormat = (zone: string): Intl.DateTimeFormat | undefined => {
  let format = ZONE_FORMATS.get(zone);
  if (format === undefined) {
    if (typeof zone !== "string" || zone.length > ZONE_NAME_MAX) return undefined;
    try {
      format = new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        hourCycle: "h23",
        era: "short",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
        weekday: "short",
      });
    } catch {
      return undefined;
    }
    if (ZONE_FORMATS.size >= ZONE_CACHE_MAX) ZONE_FORMATS.clear();
    ZONE_FORMATS.set(zone, format);
  }
  return format;
};

/**
 * This function gives the wall-clock time of `instant` in `zone`. It gives `undefined` for a name
 * that is not a time zone, and for an instant that is not a date.
 */
export function localTime(instant: number, zone: string): LocalTime | undefined {
  const format = zoneFormat(zone);
  if (format === undefined || !Number.isFinite(instant)) return undefined;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = format.formatToParts(instant);
  } catch {
    // an instant out of the range of a date
    return undefined;
  }
  const field: Record<string, string> = {};
  for (const part of parts) field[part.type] = part.value;
  const before = field["era"] === "BC" || field["era"] === "B";
  const year = before ? 1 - Number(field["year"]) : Number(field["year"]);
  const month = Number(field["month"]);
  const day = Number(field["day"]);
  const hour = Number(field["hour"]) % 24;
  const minute = Number(field["minute"]);
  const second = Number(field["second"]);
  const whole = Math.floor(instant / 1000) * 1000;
  return { year, month, day, hour, minute, second, weekday: WEEKDAYS[field["weekday"] ?? ""] ?? 0, offset: (wallOf(year, month, day, hour, minute, second) - whole) / MINUTE_MS };
}

/** The wall-clock time as an instant in UTC. `Date.UTC` reads a year from 0 to 99 as 1900 to 1999, thus this function sets the year by itself. */
const wallOf = (year: number, month: number, day: number, hour: number, minute: number, second: number): number => {
  const wall = new Date(0);
  wall.setUTCFullYear(year, month - 1, day);
  wall.setUTCHours(hour, minute, second, 0);
  return wall.getTime();
};

/** The minutes from midnight of a local time `HH:MM`. */
const minutesOf = (time: string): number | undefined => {
  const match = LOCAL_TIME.exec(time);
  return match === null ? undefined : Number(match[1]) * 60 + Number(match[2]);
};

interface CheckedWindow {
  readonly start: number;
  readonly end: number;
  readonly days: ReadonlySet<number> | undefined;
}

const isDay = (day: number): boolean => Number.isInteger(day) && day >= 0 && day <= 6;

const checked = (window: TimeWindow): CheckedWindow | undefined => {
  const start = minutesOf(window.start);
  const end = minutesOf(window.end);
  if (start === undefined || end === undefined || zoneFormat(window.zone) === undefined) return undefined;
  if (window.days !== undefined && !window.days.every(isDay)) return undefined;
  return { start, end, days: window.days === undefined ? undefined : new Set(window.days) };
};

const within = (window: CheckedWindow, local: LocalTime): boolean => {
  const minute = local.hour * 60 + local.minute;
  const startsOn = (weekday: number): boolean => window.days === undefined || window.days.has(weekday);
  if (window.start < window.end) return window.start <= minute && minute < window.end && startsOn(local.weekday);
  // across midnight, or a full day: the part from the start, then the part before the end on the next day
  return (minute >= window.start && startsOn(local.weekday)) || (minute < window.end && startsOn((local.weekday + 6) % 7));
};

/**
 * This function tells if `instant` is in the window. It does not throw. A bad window or a bad
 * instant gives `false`, and `windowProblems` finds the bad window.
 */
export function inWindow(instant: number, window: TimeWindow): boolean {
  const valid = checked(window);
  const local = valid === undefined ? undefined : localTime(instant, window.zone);
  return valid !== undefined && local !== undefined && within(valid, local);
}

/**
 * This function gives the instants at which the wall clock of `zone` shows `wall`, in order. It is
 * the inverse of `localTime`. The wall-clock time is in milliseconds with the arithmetic of UTC: the
 * UTC fields of `new Date(wall)` are the fields of the wall clock.
 *
 * - A wall-clock time in the gap of a change forward gives no instant.
 * - A wall-clock time in the hour of a change back gives two instants.
 * - A name that is not a time zone, or a wall-clock time that is not a date, gives `undefined`.
 *
 * The rule for a gap or for two instants is a choice of the caller. For example, RFC 5545 takes the
 * first of two instants, and in a gap it takes the offset before the gap. The search reads the
 * offset one day before and one day after `wall`. Thus it finds each instant when the offset
 * changes at most one time in these 2 days.
 */
export function instantsOf(wall: number, zone: string): number[] | undefined {
  if (zoneFormat(zone) === undefined || !Number.isFinite(wall)) return undefined;
  // localTime gives whole seconds: the search uses the whole second, and adds the milliseconds at the end
  const whole = Math.floor(wall / 1000) * 1000;
  const offsets = new Set<number>();
  for (const probe of [whole - DAY_MS, whole, whole + DAY_MS]) {
    const local = localTime(probe, zone);
    if (local !== undefined) offsets.add(local.offset);
  }
  // no offset: the wall-clock time is out of the range of a date
  if (offsets.size === 0) return undefined;
  const found: number[] = [];
  for (const offset of offsets) {
    // an old offset of local mean time has seconds, thus the product is rounded to the millisecond
    const instant = whole - Math.round(offset * MINUTE_MS);
    const local = localTime(instant, zone);
    if (local === undefined) continue;
    const back = wallOf(local.year, local.month, local.day, local.hour, local.minute, local.second);
    if (back === whole && !found.includes(instant)) found.push(instant);
  }
  return found.sort((a, b) => a - b).map((instant) => instant + (wall - whole));
}

/**
 * This function gives the instants in `(from, to]` at which the offset of `zone` changes, in order
 * and exact to the millisecond. At each instant, the new offset starts. The search reads the offset
 * each 6 hours of the range, thus a long range costs more reads. No zone changes its offset two
 * times in 6 hours. A name that is not a time zone, or a bound that is not a date, gives `undefined`.
 */
export function offsetChanges(from: number, to: number, zone: string): number[] | undefined {
  if (localTime(from, zone) === undefined || localTime(to, zone) === undefined) return undefined;
  return changesOf(from, to, zone);
}

/** The instants in (from, to] at which the offset of the zone changes. `offsetChanges` tells the rule. */
const changesOf = (from: number, to: number, zone: string): number[] => {
  const offsetAt = (instant: number): number | undefined => localTime(instant, zone)?.offset;
  const found: number[] = [];
  let low = from;
  let before = offsetAt(low);
  while (low < to) {
    const high = Math.min(low + DAY_MS / 4, to);
    const after = offsetAt(high);
    if (before !== undefined && after !== undefined && after !== before) {
      // the first instant with the new offset
      let left = low;
      let right = high;
      while (right - left > 1) {
        const middle = Math.floor((left + right) / 2);
        if (offsetAt(middle) === before) left = middle;
        else right = middle;
      }
      found.push(right);
    }
    low = high;
    before = after;
  }
  return found;
};

/**
 * This function gives the first instant at which the wall clock of `zone` shows `wall` or a later
 * wall-clock time. The wall-clock time is in milliseconds with the arithmetic of UTC, as for
 * `instantsOf`. Thus a time on the wall, for example the start of a day, always has an instant.
 *
 * - A wall-clock time that occurs one time gives its instant.
 * - A wall-clock time in the hour of a change back gives the first of its two instants.
 * - A wall-clock time in the gap of a change forward gives the instant of the change: the end of the gap.
 * - A name that is not a time zone, or a wall-clock time that is not a date, gives `undefined`.
 *
 * The search reads the offset one day before and one day after `wall`, as `instantsOf` does. A gap
 * that is not in these 2 days also gives `undefined`.
 */
export function firstInstantOf(wall: number, zone: string): number | undefined {
  const instants = instantsOf(wall, zone);
  if (instants === undefined) return undefined;
  if (instants.length > 0) return instants[0];
  const whole = Math.floor(wall / 1000) * 1000;
  const offsets: number[] = [];
  for (const probe of [whole - DAY_MS, whole, whole + DAY_MS]) {
    const local = localTime(probe, zone);
    if (local !== undefined) offsets.push(Math.round(local.offset * MINUTE_MS));
  }
  // A change at the instant c, from the offset o1 to the larger offset o2, skips the wall-clock times
  // from c + o1 to c + o2, without the end. Thus c is after wall - o2, and at or before wall - o1.
  const from = wall - Math.max(...offsets);
  const to = wall - Math.min(...offsets);
  const offsetAt = (instant: number): number | undefined => {
    const local = localTime(instant, zone);
    return local === undefined ? undefined : Math.round(local.offset * MINUTE_MS);
  };
  for (const change of changesOf(from, to, zone)) {
    const before = offsetAt(change - 1);
    const after = offsetAt(change);
    if (before !== undefined && after !== undefined && change + before <= wall && wall < change + after) return change;
  }
  return undefined;
}

/** The calendar month of an instant on the wall clock of a time zone. The start is in the month, and the end is not. */
export interface LocalMonth {
  /** The first instant of the 1st of the month at 00:00. When 00:00 is in a gap, it is the end of the gap. */
  readonly start: number;
  /** The `start` of the next month. */
  readonly end: number;
}

/**
 * This function gives the calendar month of `at` on the wall clock of `zone`. `firstInstantOf` gives each bound
 * from 00:00 on the 1st. A month with a change of the offset is shorter or longer than its days. A name that
 * is not a time zone, or an instant that is not a date, gives `undefined`.
 */
export function monthOf(at: number, zone: string): LocalMonth | undefined {
  const local = localTime(at, zone);
  if (local === undefined) return undefined;
  // December goes on to January of the next year
  const next = local.month === 12 ? { year: local.year + 1, month: 1 } : { year: local.year, month: local.month + 1 };
  const start = firstInstantOf(wallOf(local.year, local.month, 1, 0, 0, 0), zone);
  const end = firstInstantOf(wallOf(next.year, next.month, 1, 0, 0, 0), zone);
  return start === undefined || end === undefined ? undefined : { start, end };
}

/**
 * This function gives the next change of the window after `instant`: the first later instant at
 * which the window opens or closes. A timer can wait for it in closed form. It gives `undefined`
 * for a bad window, and when the window does not change in the 9 days after `instant`. A window
 * with no day and a full-day window on each day do not change.
 */
export function nextBoundary(instant: number, window: TimeWindow): WindowBoundary | undefined {
  const valid = checked(window);
  const local = valid === undefined ? undefined : localTime(instant, window.zone);
  if (valid === undefined || local === undefined) return undefined;
  const inside = within(valid, local);
  const horizon = instant + 9 * DAY_MS;
  // The state changes only where the wall clock shows the start or the end, or where the offset changes.
  const candidates = changesOf(instant, horizon, window.zone);
  const midnight = wallOf(local.year, local.month, local.day, 0, 0, 0);
  for (let day = -1; day <= 10; day += 1) {
    for (const minutes of [valid.start, valid.end]) candidates.push(...(instantsOf(midnight + day * DAY_MS + minutes * MINUTE_MS, window.zone) ?? []));
  }
  candidates.sort((a, b) => a - b);
  for (const at of candidates) {
    if (at <= instant || at > horizon) continue;
    const there = localTime(at, window.zone);
    if (there !== undefined && within(valid, there) !== inside) return { at, opens: !inside };
  }
  return undefined;
}

/** This function gives the problems of a window. With a problem, `inWindow` gives `false` and `nextBoundary` gives `undefined`. */
export function windowProblems(window: TimeWindow): string[] {
  const problems: string[] = [];
  if (zoneFormat(window.zone) === undefined) problems.push(`"${window.zone}" is not the IANA name of a time zone.`);
  if (minutesOf(window.start) === undefined) problems.push(`The start "${window.start}" is not a local time HH:MM from 00:00 to 23:59.`);
  if (minutesOf(window.end) === undefined) problems.push(`The end "${window.end}" is not a local time HH:MM from 00:00 to 23:59.`);
  for (const day of window.days ?? []) {
    if (!isDay(day)) problems.push(`The day ${day} is not a day of the week from 0 (Sunday) to 6.`);
  }
  if (window.days !== undefined && window.days.length === 0) problems.push("The window has no day, thus it does not open.");
  return problems;
}

// ---------------------------------------------------------------------------------------------
// Calendar dates and recurrence rules. A calendar date has no time and no zone: it is a date on a
// calendar, for example a due date or the day of a check. `dateOf` gives the date of an instant in a
// zone. The arithmetic counts whole days from 1970-01-01, thus a change of the clock has no effect on it.

/** A calendar date in the form `YYYY-MM-DD`, from `0001-01-01` to `9999-12-31`. */
export type CivilDate = string;

const CIVIL_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const pad = (value: number, width: number): string => String(value).padStart(width, "0");

/** This function gives the date of a day number from 1970-01-01. A day that is not whole, or not in the years 1 to 9999, gives `undefined`. */
export function dateOfDay(day: number): CivilDate | undefined {
  if (!Number.isInteger(day)) return undefined;
  const wall = new Date(day * DAY_MS);
  const year = wall.getUTCFullYear();
  if (!(year >= 1 && year <= 9999)) return undefined;
  return `${pad(year, 4)}-${pad(wall.getUTCMonth() + 1, 2)}-${pad(wall.getUTCDate(), 2)}`;
}

/** This function gives the count of days from 1970-01-01 to `date`. A text that is not a real date gives `undefined`. */
export function dayNumber(date: CivilDate): number | undefined {
  const match = typeof date === "string" ? CIVIL_DATE.exec(date) : null;
  if (match === null) return undefined;
  const day = wallOf(Number(match[1]), Number(match[2]), Number(match[3]), 0, 0, 0) / DAY_MS;
  return dateOfDay(day) === date ? day : undefined;
}

/** This function adds whole days to a date. A negative count goes back. A bad date or count gives `undefined`. */
export function addDays(date: CivilDate, days: number): CivilDate | undefined {
  const day = dayNumber(date);
  return day === undefined || !Number.isInteger(days) ? undefined : dateOfDay(day + days);
}

/**
 * This function adds whole months to a date. A day past the end of the new month goes to its last day. Thus
 * `2027-01-31` plus 1 month is `2027-02-28`. A bad date or count gives `undefined`.
 */
export function addMonths(date: CivilDate, months: number): CivilDate | undefined {
  const match = dayNumber(date) === undefined || !Number.isInteger(months) ? null : CIVIL_DATE.exec(date);
  if (match === null) return undefined;
  const index = Number(match[1]) * 12 + Number(match[2]) - 1 + months;
  const year = Math.floor(index / 12);
  const month = index - year * 12 + 1;
  const last = new Date(wallOf(year, month + 1, 1, 0, 0, 0) - DAY_MS).getUTCDate();
  return dateOfDay(wallOf(year, month, Math.min(Number(match[3]), last), 0, 0, 0) / DAY_MS);
}

/** This function gives the days from `from` to `to`. The count is negative when `to` is before `from`. A bad date gives `undefined`. */
export function daysBetween(from: CivilDate, to: CivilDate): number | undefined {
  const a = dayNumber(from);
  const b = dayNumber(to);
  return a === undefined || b === undefined ? undefined : b - a;
}

/** This function gives the day of the week of a date, from 0 (Sunday) to 6. A bad date gives `undefined`. */
export function weekdayOfDate(date: CivilDate): number | undefined {
  const day = dayNumber(date);
  // 1970-01-01 was a Thursday
  return day === undefined ? undefined : (((day + 4) % 7) + 7) % 7;
}

/** This function gives the calendar date of `instant` on the wall clock of `zone`. A bad zone or instant gives `undefined`. */
export function dateOf(instant: number, zone: string): CivilDate | undefined {
  const local = localTime(instant, zone);
  return local === undefined ? undefined : `${pad(local.year, 4)}-${pad(local.month, 2)}-${pad(local.day, 2)}`;
}

/**
 * A text form of an instant in UTC:
 *
 * - `rfc3339`: the instant to the second, for example `2026-12-03T15:04:05Z` (RFC 3339).
 * - `rfc3339-ms`: the instant to the millisecond, for example `2026-12-03T15:04:05.123Z`.
 * - `rfc5322`: the date of a mail header, for example `Thu, 03 Dec 2026 15:04:05 +0000` (RFC 5322).
 */
export type UtcForm = "rfc3339" | "rfc3339-ms" | "rfc5322";

const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/**
 * This function gives the text of `instant` in UTC, in the form `form` (`rfc3339` when it is absent). The text goes down
 * to the start of its second or millisecond. These instants give `undefined`:
 *
 * - an instant that is not finite, or that is not in the years 1 to 9999.
 * - in the form `rfc5322`, an instant before the year 1900, because RFC 5322 has no earlier year.
 */
export function utcText(instant: number, form: UtcForm = "rfc3339"): string | undefined {
  if (!Number.isFinite(instant)) return undefined;
  const wall = new Date(Math.floor(instant));
  const year = wall.getUTCFullYear();
  if (!(year >= 1 && year <= 9999)) return undefined;
  const time = `${pad(wall.getUTCHours(), 2)}:${pad(wall.getUTCMinutes(), 2)}:${pad(wall.getUTCSeconds(), 2)}`;
  const date = `${pad(year, 4)}-${pad(wall.getUTCMonth() + 1, 2)}-${pad(wall.getUTCDate(), 2)}`;
  if (form === "rfc3339") return `${date}T${time}Z`;
  if (form === "rfc3339-ms") return `${date}T${time}.${pad(wall.getUTCMilliseconds(), 3)}Z`;
  if (form === "rfc5322" && year >= 1900) {
    return `${WEEKDAY_NAMES[wall.getUTCDay()] ?? ""}, ${pad(wall.getUTCDate(), 2)} ${MONTH_NAMES[wall.getUTCMonth()] ?? ""} ${pad(year, 4)} ${time} +0000`;
  }
  return undefined;
}

/** The smallest part of a wall-clock text: the minute, the second or the millisecond. */
export type WallPrecision = "minute" | "second" | "ms";

/**
 * This function gives the text of `instant` on the wall clock of `zone`: `2026-12-03 10:04:05`. The parts are in the order
 * of ISO 8601, with a space before the time. `wallInstant` reads the text back.
 *
 * - `precision` is the smallest part: `2026-12-03 10:04`, `2026-12-03 10:04:05` (the default) or `2026-12-03 10:04:05.123`.
 * - The text goes down to the start of that part. It has no offset, so a local time that occurs two times has one text.
 * - A name that is not a time zone, an instant that is not a date, or a year out of 1 to 9999 gives `undefined`.
 */
export function wallText(instant: number, zone: string, precision: WallPrecision = "second"): string | undefined {
  const whole = Math.floor(instant);
  const local = localTime(whole, zone);
  if (local === undefined || local.year < 1 || local.year > 9999) return undefined;
  const minute = `${pad(local.year, 4)}-${pad(local.month, 2)}-${pad(local.day, 2)} ${pad(local.hour, 2)}:${pad(local.minute, 2)}`;
  if (precision === "minute") return minute;
  const second = `${minute}:${pad(local.second, 2)}`;
  if (precision === "second") return second;
  // An instant before 1970 has a negative rest, so the rest takes one second more
  return `${second}.${pad(((whole % 1000) + 1000) % 1000, 3)}`;
}

const WALL_TIME = /^(\d{4}-\d{2}-\d{2})[ Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;

/**
 * This function gives the instant of a wall-clock text of `zone`, for example `2026-12-03 10:04`. The text can have the
 * seconds, with at most 3 digits of their fraction. A `T` can replace the space, as in an input of the type
 * `datetime-local`. It is the inverse of `wallText`. The rule of `firstInstantOf` applies:
 *
 * - A local time that occurs two times gives its first instant.
 * - A local time in the gap of a change forward gives the end of the gap.
 * - A text in another form, a date or a time that is not real, or a name that is not a time zone gives `undefined`.
 *   A text with an offset is in another form: `instantNanos` reads it.
 */
export function wallInstant(text: string, zone: string): number | undefined {
  const match = typeof text === "string" ? WALL_TIME.exec(text) : null;
  if (match === null) return undefined;
  const [, date = "", hours, minutes, seconds = "0", fraction = ""] = match;
  const day = dayNumber(date);
  const hour = Number(hours);
  const minute = Number(minutes);
  const second = Number(seconds);
  if (day === undefined || hour > 23 || minute > 59 || second > 59) return undefined;
  return firstInstantOf(day * DAY_MS + (hour * 60 + minute) * MINUTE_MS + second * 1000 + Number(fraction.padEnd(3, "0")), zone);
}

/** The options of `dayText`. The zone is necessary. Each flag adds one part to the text of the day. */
export interface DayTextOptions {
  /** The IANA name of the zone of the reader, for example `America/New_York`. The function does not read the zone of the host. */
  readonly zone: string;
  /** True adds the year: `Dec 3, 2026`. */
  readonly year?: boolean | undefined;
  /** True adds the day of the week before the date: `Thu, Dec 3`. */
  readonly weekday?: boolean | undefined;
  /** True adds the time on a clock of 12 hours: `Dec 3, 2:05 PM`. */
  readonly clock?: boolean | undefined;
  /** True adds the seconds to the time: `Dec 3, 2:05:09 PM`. It needs `clock: true`. With no clock, it changes nothing. */
  readonly seconds?: boolean | undefined;
  /**
   * False leaves out the day, with its year and its day of the week, so the text is only the time: `2:05 PM`.
   * It needs `clock: true`. When it is absent, the text has the date.
   */
  readonly date?: boolean | undefined;
  /**
   * The BCP 47 tag of the language of the reader, for example `de-DE`. When it is absent, the text is en-US.
   * Each other language gives its own order of the parts, its own names and its own clock: `Do., 3. Dez., 20:05`.
   */
  readonly locale?: string | undefined;
}

/** The language of `dayText` with fixed names. */
const FIXED_LOCALE = "en-US";

/** The longest language tag that `dayText` reads. A longer text is not a tag. */
const LOCALE_NAME_MAX = 100;

/** The formats of `dayText` in the languages with no fixed names. The limit is the same as for the zones. */
const DAY_FORMATS = new Map<string, Intl.DateTimeFormat>();

const dayFormat = (locale: string, options: DayTextOptions): Intl.DateTimeFormat | undefined => {
  if (typeof locale !== "string" || locale.length > LOCALE_NAME_MAX) return undefined;
  const date = options.date !== false;
  const shape = [date, date && options.year === true, date && options.weekday === true, options.clock === true, options.clock === true && options.seconds === true];
  const key = JSON.stringify([locale, options.zone, ...shape]);
  let format = DAY_FORMATS.get(key);
  if (format === undefined) {
    const [day, year, weekday, clock, seconds] = shape;
    try {
      format = new Intl.DateTimeFormat(locale, {
        timeZone: options.zone,
        ...(day === true ? { month: "short", day: "numeric" } : {}),
        ...(year === true ? { year: "numeric" } : {}),
        ...(weekday === true ? { weekday: "short" } : {}),
        ...(clock === true ? { hour: "numeric", minute: "2-digit" } : {}),
        ...(seconds === true ? { second: "2-digit" } : {}),
      });
    } catch {
      return undefined;
    }
    if (DAY_FORMATS.size >= ZONE_CACHE_MAX) DAY_FORMATS.clear();
    DAY_FORMATS.set(key, format);
  }
  return format;
};

/**
 * This function gives the text of the day of `instant` on the wall clock of `options.zone`, for example `Dec 3`.
 * The options add the day of the week, the year and the time: `Thu, Dec 3, 2026, 2:05 PM`.
 * With `clock: true` and `date: false`, the text is only the time: `2:05 PM`.
 * With `clock: true` and `seconds: true`, the time has its seconds: `2:05:09 PM`. The function drops the milliseconds.
 *
 * - The en-US text comes from `localTime` and fixed names. It does not come from the text of `Intl`, so each host gives the same text.
 *   For example, a new ICU puts a narrow space (U+202F) before `PM`, and this function puts a space.
 * - A local time that occurs two times gives the same text two times.
 * - A bad zone, an instant that is not a date, or a year out of 1 to 9999 gives `undefined`.
 * - `date: false` with no `clock: true` leaves no part of the text, so it gives `undefined`.
 * - With another `locale`, the text comes from `Intl.DateTimeFormat`, with plain spaces. Its words are those of the ICU of the host.
 *   A test of a page can pin such a text for one host only. A text that is not a language tag gives `undefined`.
 */
export function dayText(instant: number, options: DayTextOptions): string | undefined {
  const local = localTime(instant, options.zone);
  if (local === undefined || local.year < 1 || local.year > 9999) return undefined;
  const seconds = options.seconds === true ? `:${pad(local.second, 2)}` : "";
  const clock = `${String(local.hour % 12 === 0 ? 12 : local.hour % 12)}:${pad(local.minute, 2)}${seconds} ${local.hour < 12 ? "AM" : "PM"}`;
  if (options.date === false && options.clock !== true) return undefined;
  const locale = options.locale ?? FIXED_LOCALE;
  if (locale !== FIXED_LOCALE) return dayFormat(locale, options)?.format(instant).replace(/[\u00a0\u202f]/g, " ");
  if (options.date === false) return clock;
  const parts = [`${MONTH_NAMES[local.month - 1] ?? ""} ${String(local.day)}`];
  if (options.weekday === true) parts.unshift(WEEKDAY_NAMES[local.weekday] ?? "");
  if (options.year === true) parts.push(String(local.year));
  if (options.clock === true) parts.push(clock);
  return parts.join(", ");
}

const RFC3339_TIME = /^(\d{4}-\d{2}-\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

/**
 * This function gives the instant of an RFC 3339 text in nanoseconds from 1970-01-01T00:00:00Z, for example
 * `2026-12-03T10:04:05.000000001-05:00`. Two instants compare exactly as bigints, also in different offsets.
 * These texts give `undefined`:
 *
 * - a text that is not in the form of RFC 3339 (section 5.6), or that is not a real date from the years 1 to 9999.
 * - a fraction of a second with more than 9 digits, because the unit is the nanosecond.
 * - a leap second (`:60`), because the count of nanoseconds has no leap seconds.
 */
export function instantNanos(text: string): bigint | undefined {
  const match = typeof text === "string" ? RFC3339_TIME.exec(text) : null;
  if (match === null) return undefined;
  const [, date = "", hours, minutes, seconds, fraction = "", sign, offsetHours, offsetMinutes] = match;
  const day = dayNumber(date);
  const hour = Number(hours);
  const minute = Number(minutes);
  const second = Number(seconds);
  if (day === undefined || hour > 23 || minute > 59 || second > 59) return undefined;
  let offset = 0;
  if (sign !== undefined) {
    const offsetHour = Number(offsetHours);
    const offsetMinute = Number(offsetMinutes);
    if (offsetHour > 23 || offsetMinute > 59) return undefined;
    offset = (sign === "-" ? -1 : 1) * (offsetHour * 60 + offsetMinute);
  }
  // The local time is the UTC time plus the offset
  const whole = day * 86_400 + hour * 3600 + (minute - offset) * 60 + second;
  return BigInt(whole) * 1_000_000_000n + BigInt(fraction.padEnd(9, "0"));
}

/**
 * This function gives the RFC 3339 text of an instant in nanoseconds from 1970-01-01T00:00:00Z, on the clock of an offset
 * of `offsetMinutes` from UTC. It is the inverse of `instantNanos`: `instantNanos(instantText(n, m))` is `n`.
 *
 * - The fraction of the second has no zero at its end. A whole second has no fraction.
 * - The offset 0 gives `Z`. Another offset gives `+hh:mm` or `-hh:mm`.
 * - An offset that is not an integer from -1439 to 1439 gives `undefined`. A local date out of the years 1 to 9999 also gives `undefined`.
 */
export function instantText(nanos: bigint, offsetMinutes = 0): string | undefined {
  if (typeof nanos !== "bigint" || !Number.isInteger(offsetMinutes) || Math.abs(offsetMinutes) > 1439) return undefined;
  const local = nanos + BigInt(offsetMinutes) * 60_000_000_000n;
  // A bigint division goes to zero, so an instant before 1970 takes one second from its whole part
  const rest = ((local % 1_000_000_000n) + 1_000_000_000n) % 1_000_000_000n;
  const whole = Number((local - rest) / 1_000_000_000n);
  const day = Math.floor(whole / 86_400);
  const date = dateOfDay(day);
  if (date === undefined) return undefined;
  const second = whole - day * 86_400;
  const time = `${pad(Math.floor(second / 3600), 2)}:${pad(Math.floor(second / 60) % 60, 2)}:${pad(second % 60, 2)}`;
  const fraction = rest === 0n ? "" : `.${rest.toString().padStart(9, "0").replace(/0+$/, "")}`;
  const size = Math.abs(offsetMinutes);
  const zone = offsetMinutes === 0 ? "Z" : `${offsetMinutes < 0 ? "-" : "+"}${pad(Math.floor(size / 60), 2)}:${pad(size % 60, 2)}`;
  return `${date}T${time}${fraction}${zone}`;
}

/**
 * A rule that repeats on calendar dates, as data: each `every` days, weeks, months or years from `start`.
 *
 * - Each date comes from `start`, not from the date before it. Thus a monthly rule from the 31st gives the 28th
 *   in February, and the 31st again in March.
 * - `until` is the last date that the rule can give. `count` is the maximum count of dates.
 */
export interface Recurrence {
  readonly start: CivilDate;
  /** The step, a whole number of 1 or more. */
  readonly every: number;
  readonly unit: "day" | "week" | "month" | "year";
  readonly until?: CivilDate | undefined;
  readonly count?: number | undefined;
}

const UNITS: ReadonlySet<string> = new Set(["day", "week", "month", "year"]);

/** This function gives the problems of a rule. With a problem, each function of the rule gives `undefined` or no date. */
export function recurrenceProblems(rule: Recurrence): string[] {
  const problems: string[] = [];
  if (dayNumber(rule.start) === undefined) problems.push(`The start "${rule.start}" is not a date YYYY-MM-DD.`);
  if (!(Number.isInteger(rule.every) && rule.every >= 1)) problems.push(`The step ${rule.every} is not a whole number of 1 or more.`);
  if (!UNITS.has(rule.unit)) problems.push(`The unit "${rule.unit}" is not day, week, month or year.`);
  if (rule.until !== undefined && dayNumber(rule.until) === undefined) problems.push(`The end "${rule.until}" is not a date YYYY-MM-DD.`);
  if (rule.count !== undefined && !(Number.isInteger(rule.count) && rule.count >= 0)) problems.push(`The count ${rule.count} is not a whole number of 0 or more.`);
  return problems;
}

/** The date of occurrence `n` (from 0) of a good rule. This function does not examine `until` and `count`. */
const rawOccurrence = (rule: Recurrence, n: number): CivilDate | undefined => {
  switch (rule.unit) {
    case "day":
      return addDays(rule.start, n * rule.every);
    case "week":
      return addDays(rule.start, n * rule.every * 7);
    case "month":
      return addMonths(rule.start, n * rule.every);
    case "year":
      return addMonths(rule.start, n * rule.every * 12);
  }
};

const inRule = (rule: Recurrence, n: number, date: CivilDate | undefined): date is CivilDate =>
  date !== undefined &&
  (rule.count === undefined || n < rule.count) &&
  (rule.until === undefined || (dayNumber(date) ?? Infinity) <= (dayNumber(rule.until) ?? -Infinity));

/** This function gives the date of occurrence `n` of the rule, from 0. Past `until` or `count`, and for a bad rule, it gives `undefined`. */
export function occurrence(rule: Recurrence, n: number): CivilDate | undefined {
  if (!Number.isInteger(n) || n < 0 || recurrenceProblems(rule).length > 0) return undefined;
  const date = rawOccurrence(rule, n);
  return inRule(rule, n, date) ? date : undefined;
}

/** The mean days of one step of each unit, for the first estimate of an index. */
const MEAN_DAYS: Readonly<Record<Recurrence["unit"], number>> = { day: 1, week: 7, month: 30.436875, year: 365.2425 };

/** The index of the first occurrence on or after the day, for a good rule. The dates of a rule only go up. */
const firstIndexFrom = (rule: Recurrence, day: number): number => {
  const start = dayNumber(rule.start) ?? 0;
  if (day <= start) return 0;
  const at = (n: number): number | undefined => dayNumber(rawOccurrence(rule, n) ?? "");
  // The estimate is near the index. The loops move it down, then up, to the first date on or after the day.
  let n = Math.max(0, Math.floor((day - start) / (rule.every * MEAN_DAYS[rule.unit])));
  while (n > 0 && (at(n - 1) ?? Infinity) >= day) n -= 1;
  while ((at(n) ?? Infinity) < day) n += 1;
  return n;
};

/** This function gives the first date of the rule on or after `date`. It gives `undefined` when the rule has no such date. */
export function nextOccurrence(rule: Recurrence, date: CivilDate): CivilDate | undefined {
  const day = dayNumber(date);
  if (day === undefined || recurrenceProblems(rule).length > 0) return undefined;
  const n = firstIndexFrom(rule, day);
  const found = rawOccurrence(rule, n);
  return inRule(rule, n, found) ? found : undefined;
}

/**
 * This function gives the dates of the rule from `from` to `to`, with the two ends, in order. It gives at most
 * `limit` dates (1,000 when it is absent). A bad rule or date gives no date.
 */
export function occurrencesBetween(rule: Recurrence, from: CivilDate, to: CivilDate, limit = 1000): CivilDate[] {
  const a = dayNumber(from);
  const b = dayNumber(to);
  if (a === undefined || b === undefined || recurrenceProblems(rule).length > 0) return [];
  const out: CivilDate[] = [];
  for (let n = firstIndexFrom(rule, a); out.length < limit; n += 1) {
    const date = rawOccurrence(rule, n);
    if (!inRule(rule, n, date) || (dayNumber(date) ?? Infinity) > b) break;
    out.push(date);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Schedules: the opening hours of a shop, as data. A schedule is a list of rules in a time zone. Each
// rule selects days by a date range, a day of the week and a named calendar of dates (for example the
// public holidays), and gives the open spans of local time on each day that it selects. The entry
// `@mark1russell7/algebra/opening-hours` reads the `opening_hours` text of OpenStreetMap into a schedule.

/** A range of dates, with its two ends. The two ends are `MM-DD` for each year, or the two are `YYYY-MM-DD`. */
export interface DateRange {
  readonly from: string;
  readonly to: string;
}

/**
 * A span of local time on a day. The start is in the span, and the end is not.
 *
 * - `start` is from `00:00` to `23:59`. `end` is from `00:00` to `48:00`.
 * - An end at or before the start, or an end after `24:00`, is on the next day. An end equal to the start gives 24 hours.
 */
export interface TimeSpan {
  readonly start: string;
  readonly end: string;
}

/**
 * A rule of a schedule. A rule selects a date when each selector that is present selects it:
 *
 * - `dates`: the date is in one of the ranges. A range of `MM-DD` ends with `from` after `to` crosses the new year.
 * - `days` and `holidays` together: the day of the week is in `days`, or the date is in one of the calendars of `holidays`.
 * - `during`: the date is in one of these calendars. For example, `during: ["SH"]` selects the dates of the school holidays.
 */
export interface ScheduleRule {
  readonly dates?: readonly DateRange[] | undefined;
  /** The days of the week, from 0 (Sunday) to 6. */
  readonly days?: readonly number[] | undefined;
  /** The names of calendars, for example `PH`. A date in one of them is selected as a day of `days` is. */
  readonly holidays?: readonly string[] | undefined;
  readonly during?: readonly string[] | undefined;
  /** The open spans of each selected date. When `times` and `off` are absent, the rule opens the full day. */
  readonly times?: readonly TimeSpan[] | undefined;
  /** True: the rule closes. With `times`, it closes only these spans. Without `times`, it closes the full date. */
  readonly off?: boolean | undefined;
  /** True: the rule adds its spans to the spans of the earlier rules. False or absent: it replaces them on each date that it selects. */
  readonly add?: boolean | undefined;
  /** A text for a person, for example "by appointment". It has no effect on the spans. */
  readonly comment?: string | undefined;
}

/**
 * A schedule as data. The rules apply to each date, one after the other:
 *
 * - A rule that selects a date replaces the spans of the earlier rules on that date. A rule with `add` adds its spans.
 * - A rule with `off` closes its spans, or the full date when it has no `times`.
 * - The part of a span on the next day stays open, also when a rule changes the next day.
 * - The spans follow the time on the wall when the clock changes, as a `TimeWindow` does. A start or an end in a gap
 *   moves to the end of the gap. An hour that occurs two times is open two times.
 *
 * With no rule, the schedule does not open.
 */
export interface Schedule {
  /** The IANA name of the time zone, for example `America/New_York`. */
  readonly zone: string;
  readonly rules: readonly ScheduleRule[];
}

/** Named calendars of dates, for example `{ PH: ["2026-12-25", "2027-01-01"] }`. A text that is not a date has no effect. */
export type Calendars = Readonly<Record<string, readonly CivilDate[]>>;

/** An open span of instants: `from` is in it, and `to` is not. */
export interface OpenSpan {
  readonly from: number;
  readonly to: number;
}

/** The longest range of `scheduleSpans`, and the longest look ahead of `nextScheduleBoundary`, in days. */
export const SCHEDULE_DAYS_MAX = 3660;

const SPAN_END = /^(\d{2}):([0-5]\d)$/;
const MONTH_DAY = /^(\d{2})-(\d{2})$/;
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** The minutes of an end of a span, from `00:00` to `48:00`. */
const endMinutesOf = (time: string): number | undefined => {
  const match = typeof time === "string" ? SPAN_END.exec(time) : null;
  const minutes = match === null ? Infinity : Number(match[1]) * 60 + Number(match[2]);
  return minutes <= 2880 ? minutes : undefined;
};

const isMonthDay = (text: string): boolean => {
  const match = typeof text === "string" ? MONTH_DAY.exec(text) : null;
  if (match === null) return false;
  const month = Number(match[1]);
  const day = Number(match[2]);
  return month >= 1 && month <= 12 && day >= 1 && day <= (DAYS_IN_MONTH[month - 1] ?? 0);
};

const isRecordValue = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const isNameList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.length > 0 && value.every((name) => typeof name === "string" && name.length > 0);

/** A span in minutes from the start of its date. The end is after the start. */
type MinuteSpan = readonly [number, number];

const spanMinutes = (span: TimeSpan): MinuteSpan | undefined => {
  const start = isRecordValue(span) && typeof span.start === "string" ? minutesOf(span.start) : undefined;
  const end = isRecordValue(span) && typeof span.end === "string" ? endMinutesOf(span.end) : undefined;
  if (start === undefined || end === undefined) return undefined;
  return [start, end <= start && end <= 1440 ? end + 1440 : end];
};

const rangeProblem = (range: DateRange): string | undefined => {
  const from: unknown = isRecordValue(range) ? range.from : undefined;
  const to: unknown = isRecordValue(range) ? range.to : undefined;
  const text = `the range ${String(from)} to ${String(to)}`;
  if (typeof from !== "string" || typeof to !== "string") return `${text} is not two dates MM-DD or two dates YYYY-MM-DD.`;
  if (dayNumber(from) !== undefined && dayNumber(to) !== undefined) return from > to ? `${text} ends before it starts.` : undefined;
  return isMonthDay(from) && isMonthDay(to) ? undefined : `${text} is not two dates MM-DD or two dates YYYY-MM-DD.`;
};

const ruleProblems = (rule: ScheduleRule, at: string): string[] => {
  // The check is on a copy of type unknown, thus `rule` keeps its fields for the reads below.
  const value: unknown = rule;
  if (!isRecordValue(value)) return [`${at} is not an object.`];
  const problems: string[] = [];
  if (rule.dates !== undefined) {
    if (!Array.isArray(rule.dates) || rule.dates.length === 0) problems.push(`${at}: the dates are not a list of 1 or more ranges.`);
    else for (const problem of rule.dates.map(rangeProblem)) if (problem !== undefined) problems.push(`${at}: ${problem}`);
  }
  if (rule.days !== undefined && !(Array.isArray(rule.days) && rule.days.length > 0 && rule.days.every(isDay))) problems.push(`${at}: the days are not a list of 1 or more days from 0 (Sunday) to 6.`);
  if (rule.holidays !== undefined && !isNameList(rule.holidays)) problems.push(`${at}: the holidays are not a list of 1 or more calendar names.`);
  if (rule.during !== undefined && !isNameList(rule.during)) problems.push(`${at}: "during" is not a list of 1 or more calendar names.`);
  if (rule.times !== undefined) {
    if (!Array.isArray(rule.times) || rule.times.length === 0) problems.push(`${at}: the times are not a list of 1 or more spans.`);
    else
      for (const span of rule.times) {
        if (spanMinutes(span) === undefined) problems.push(`${at}: the span ${JSON.stringify(span)} is not { start: "HH:MM" from 00:00 to 23:59, end: "HH:MM" from 00:00 to 48:00 }.`);
      }
  }
  if (rule.off !== undefined && typeof rule.off !== "boolean") problems.push(`${at}: "off" is not true or false.`);
  if (rule.add !== undefined && typeof rule.add !== "boolean") problems.push(`${at}: "add" is not true or false.`);
  if (rule.comment !== undefined && typeof rule.comment !== "string") problems.push(`${at}: the comment is not a text.`);
  return problems;
};

/** This function gives the problems of a schedule. With a problem, each function of the schedule gives `undefined`. */
export function scheduleProblems(schedule: Schedule): string[] {
  if (!isRecordValue(schedule)) return ["The schedule is not an object { zone, rules }."];
  const problems: string[] = [];
  if (zoneFormat(schedule.zone) === undefined) problems.push(`"${String(schedule.zone)}" is not the IANA name of a time zone.`);
  if (!Array.isArray(schedule.rules)) return [...problems, "The rules are not a list."];
  schedule.rules.forEach((rule, index) => problems.push(...ruleProblems(rule, `Rule ${index + 1}`)));
  return problems;
}

interface CheckedRule {
  readonly dates: readonly DateRange[] | undefined;
  readonly days: ReadonlySet<number> | undefined;
  readonly holidays: readonly string[] | undefined;
  readonly during: readonly string[] | undefined;
  readonly times: readonly MinuteSpan[] | undefined;
  readonly off: boolean;
  readonly add: boolean;
}

interface CheckedSchedule {
  readonly zone: string;
  readonly rules: readonly CheckedRule[];
  readonly calendars: ReadonlyMap<string, ReadonlySet<string>>;
}

const checkedSchedule = (schedule: Schedule, calendars: Calendars | undefined): CheckedSchedule | undefined => {
  if (scheduleProblems(schedule).length > 0) return undefined;
  const named = new Map<string, Set<string>>();
  if (isRecordValue(calendars)) {
    for (const [name, dates] of Object.entries(calendars)) {
      if (Array.isArray(dates)) named.set(name, new Set(dates.filter((date: unknown): date is string => typeof date === "string" && dayNumber(date) !== undefined)));
    }
  }
  const rules = schedule.rules.map(
    (rule): CheckedRule => ({
      dates: rule.dates,
      days: rule.days === undefined ? undefined : new Set(rule.days),
      holidays: rule.holidays,
      during: rule.during,
      times: rule.times?.map((span) => spanMinutes(span) ?? [0, 0]),
      off: rule.off === true,
      add: rule.add === true,
    })
  );
  return { zone: schedule.zone, rules, calendars: named };
};

const inRange = (range: DateRange, date: CivilDate): boolean => {
  if (range.from.length > 5) return range.from <= date && date <= range.to;
  const monthDay = date.slice(5);
  return range.from <= range.to ? range.from <= monthDay && monthDay <= range.to : monthDay >= range.from || monthDay <= range.to;
};

const selects = (rule: CheckedRule, date: CivilDate, weekday: number, calendars: ReadonlyMap<string, ReadonlySet<string>>): boolean => {
  const inCalendar = (name: string): boolean => calendars.get(name)?.has(date) === true;
  if (rule.dates !== undefined && !rule.dates.some((range) => inRange(range, date))) return false;
  if ((rule.days !== undefined || rule.holidays !== undefined) && !(rule.days?.has(weekday) === true || rule.holidays?.some(inCalendar) === true)) return false;
  return rule.during === undefined || rule.during.some(inCalendar);
};

/** The spans of `spans` without the parts in `cuts`. */
const without = (spans: readonly MinuteSpan[], cuts: readonly MinuteSpan[]): MinuteSpan[] => {
  let out = [...spans];
  for (const [cutStart, cutEnd] of cuts) {
    out = out.flatMap(([start, end]): MinuteSpan[] => {
      if (cutEnd <= start || end <= cutStart) return [[start, end]];
      const parts: MinuteSpan[] = [];
      if (start < cutStart) parts.push([start, cutStart]);
      if (cutEnd < end) parts.push([cutEnd, end]);
      return parts;
    });
  }
  return out;
};

const FULL_DAY: readonly MinuteSpan[] = [[0, 1440]];

/** The open spans of one date, in minutes from its start, in the order of their starts. */
const spansOfDate = (schedule: CheckedSchedule, date: CivilDate, weekday: number): MinuteSpan[] => {
  let spans: MinuteSpan[] = [];
  for (const rule of schedule.rules) {
    if (!selects(rule, date, weekday, schedule.calendars)) continue;
    if (rule.off) spans = rule.times === undefined ? [] : without(spans, rule.times);
    else spans = rule.add ? [...spans, ...(rule.times ?? FULL_DAY)] : [...(rule.times ?? FULL_DAY)];
  }
  return spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
};

/** The longest offset of a zone from UTC, east and west, in milliseconds, with a margin. */
const OFFSET_EAST_MS = 15 * 60 * MINUTE_MS;
const OFFSET_WEST_MS = 13 * 60 * MINUTE_MS;

/**
 * The instants at which the clock of the zone shows a time in `[wallFrom, wallTo)`, as spans in order. In each part
 * with one offset, an instant is in the span when the instant plus the offset is. Thus a gap has no instant, and an
 * hour that occurs two times gives two spans.
 */
const instantsOfWallSpan = (wallFrom: number, wallTo: number, zone: string): OpenSpan[] => {
  const from = wallFrom - OFFSET_EAST_MS;
  const to = wallTo + OFFSET_WEST_MS;
  const edges = [from, ...changesOf(from, to, zone), to];
  const out: { from: number; to: number }[] = [];
  for (let index = 0; index + 1 < edges.length; index += 1) {
    const start = edges[index] as number;
    const end = edges[index + 1] as number;
    const local = localTime(start, zone);
    if (local === undefined) continue;
    const offset = Math.round(local.offset * MINUTE_MS);
    const a = Math.max(start, wallFrom - offset);
    const b = Math.min(end, wallTo - offset);
    if (a >= b) continue;
    const last = out[out.length - 1];
    if (last !== undefined && a <= last.to) last.to = Math.max(last.to, b);
    else out.push({ from: a, to: b });
  }
  return out;
};

/**
 * The open spans of the date with the day number `day`, as instants. Each span of a date `d` starts at
 * `firstInstantOf(d)` or later, because its wall-clock times are on `d` or later.
 */
const instantSpansOfDay = (schedule: CheckedSchedule, day: number): OpenSpan[] => {
  const date = dateOfDay(day);
  const weekday = date === undefined ? undefined : weekdayOfDate(date);
  if (date === undefined || weekday === undefined) return [];
  return spansOfDate(schedule, date, weekday).flatMap(([start, end]) => instantsOfWallSpan(day * DAY_MS + start * MINUTE_MS, day * DAY_MS + end * MINUTE_MS, schedule.zone));
};

/** The spans in the order of their starts, with each overlap and each touch merged. */
const mergeSpans = (spans: readonly OpenSpan[]): OpenSpan[] => {
  const out: { from: number; to: number }[] = [];
  for (const span of [...spans].sort((a, b) => a.from - b.from)) {
    const last = out[out.length - 1];
    if (last !== undefined && span.from <= last.to) last.to = Math.max(last.to, span.to);
    else out.push({ from: span.from, to: span.to });
  }
  return out;
};

/** The day number of the date of an instant on the clock of the zone. */
const dayOfInstant = (instant: number, zone: string): number | undefined => {
  const date = dateOf(instant, zone);
  return date === undefined ? undefined : dayNumber(date);
};

/**
 * This function gives the open spans of the schedule from `from` to `to`, in order, with no overlap and no
 * two spans that touch. The spans are cut at `from` and `to`. It gives `undefined` for a bad schedule, a bad
 * instant, and a range longer than `SCHEDULE_DAYS_MAX` days.
 */
export function scheduleSpans(from: number, to: number, schedule: Schedule, calendars?: Calendars): OpenSpan[] | undefined {
  const valid = checkedSchedule(schedule, calendars);
  const first = valid === undefined ? undefined : dayOfInstant(from, valid.zone);
  const last = valid === undefined ? undefined : dayOfInstant(to, valid.zone);
  if (valid === undefined || first === undefined || last === undefined || last - first > SCHEDULE_DAYS_MAX) return undefined;
  const spans: OpenSpan[] = [];
  // A span of a date ends 48 hours after the start of the date at the latest, thus 2 dates before `from` are enough.
  // Each span of a later date than `last` starts after `to`.
  for (let day = first - 2; day <= last; day += 1) spans.push(...instantSpansOfDay(valid, day));
  return mergeSpans(spans)
    .filter((span) => span.to > from && span.from < to)
    .map((span) => ({ from: Math.max(span.from, from), to: Math.min(span.to, to) }));
}

/** This function tells if the schedule is open at `instant`. It gives `undefined` for a bad schedule or a bad instant. */
export function inSchedule(instant: number, schedule: Schedule, calendars?: Calendars): boolean | undefined {
  const spans = scheduleSpans(instant, instant + 1, schedule, calendars);
  return spans === undefined ? undefined : spans.length > 0;
}

/**
 * This function gives the next change of the schedule after `instant`: the first later instant at which it
 * opens or closes. It looks ahead `days` days (366 when it is absent, `SCHEDULE_DAYS_MAX` at most). It gives
 * `undefined` for a bad schedule, and when the schedule does not change in that time.
 */
export function nextScheduleBoundary(instant: number, schedule: Schedule, calendars?: Calendars, days: number = 366): WindowBoundary | undefined {
  const valid = checkedSchedule(schedule, calendars);
  const today = valid === undefined ? undefined : dayOfInstant(instant, valid.zone);
  if (valid === undefined || today === undefined || !(Number.isInteger(days) && days >= 0 && days <= SCHEDULE_DAYS_MAX)) return undefined;
  let spans: OpenSpan[] = [];
  for (let day = today - 2; day <= today + days; day += 1) {
    spans = mergeSpans([...spans, ...instantSpansOfDay(valid, day)]).filter((span) => span.to > instant);
    if (spans.length === 0) continue;
    // Each span of a later date starts at `bound` or later. Thus a start before `bound` is final, and an end
    // before `bound` is final.
    const bound = firstInstantOf((day + 1) * DAY_MS, valid.zone);
    const next = spans[0] as OpenSpan;
    if (bound === undefined) return undefined;
    if (next.from > instant && next.from < bound) return { at: next.from, opens: true };
    if (next.from <= instant && next.to < bound) return { at: next.to, opens: false };
  }
  return undefined;
}
