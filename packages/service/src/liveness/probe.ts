// The probe of the liveness check and its texts. The worker of the check loads this module, so it loads only the heartbeat,
// the clock and two modules of Node.

import { readFileSync, writeFileSync } from "node:fs";
import { freemem } from "node:os";
import type { Clock } from "../clock.ts";
import { detectionTime, type Heartbeat, heartbeat } from "../heartbeat.ts";

/** These rules hold the interval of the pings, the time limit of each ping, and the misses in sequence that end the process. */
export interface LivenessRules {
  readonly intervalMs: number;
  readonly timeoutMs: number;
  readonly misses: number;
  /** This time after the start of the probe is a grace: a miss counts only after a first answer. The default is 0. */
  readonly startGraceMs?: number | undefined;
}

/** These rules are the default: one ping each 30 s, a time limit of 10 s, 2 misses, and a start grace of 5 min. */
export const LIVENESS_RULES: LivenessRules = Object.freeze({ intervalMs: 30_000, timeoutMs: 10_000, misses: 2, startGraceMs: 300_000 });

/** This type is the reason of an end: no answer since the start of the probe, or no answer after an answer. */
export type LivenessEndReason = "start-stall" | "hang";

/** This record tells of an end by the check. The next process reads it and names it in its start line. */
export interface LivenessEnd {
  readonly pid: number;
  readonly at: string;
  readonly reason: LivenessEndReason;
  /** This text is the wall time of the last answer. It is null when the process did not answer at any time. */
  readonly lastAnswer: string | null;
  readonly freeBytes: number;
}

/** This function gives the most time that the probe takes to find a hang, in ms. */
export const livenessDetectionMs = (rules: LivenessRules = LIVENESS_RULES): number => detectionTime(rules.intervalMs, rules.timeoutMs, rules.misses);

/** This function gives a time in ms as words: `30 s` from 1 s up, else `100 ms`. */
export const durationWords = (ms: number): string => (ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms)} ms`);

const mib = (bytes: number): number => Math.round(bytes / (1024 * 1024));

/**
 * This function gives the address of the liveness probe from the probe bases of a host, or null when the host has none.
 * It takes the base with the origin of `prefer`, else the first base.
 */
export const livenessUrl = (probeBases: readonly string[], prefer?: string): string | null => {
  const origin = prefer !== undefined && URL.canParse(prefer) ? new URL(prefer).origin : null;
  const base = probeBases.find((candidate) => origin !== null && candidate.startsWith(`${origin}/`)) ?? probeBases[0];
  if (base === undefined) return null;
  // a loop, and not the expression /\/+$/: that expression takes quadratic time on an address with many slashes
  let end = base.length;
  while (base[end - 1] === "/") end -= 1;
  return `${base.slice(0, end)}/liveness`;
};

/** This function sends one probe. It gives true only for the answer 200. A time limit or an error gives false. */
export const pingLiveness = async (url: string, signal: AbortSignal): Promise<boolean> => {
  try {
    const response = await fetch(url, { redirect: "manual", signal });
    await response.arrayBuffer();
    return response.status === 200;
  } catch {
    return false;
  }
};

/** These parts make a probe. A test gives a fake clock and a fake ping. */
export interface ProbeParts {
  readonly url: string;
  /** This function tells if the lifecycle of the program runs. A miss counts only then. */
  readonly running: () => boolean;
  readonly log: (line: string) => void;
  /** This function ends the process. The probe uses it one time, after the last miss. */
  readonly end: () => void;
  readonly ping?: ((url: string, signal: AbortSignal) => Promise<boolean>) | undefined;
  readonly rules?: LivenessRules | undefined;
  readonly clock?: Clock | undefined;
  /** This function gives the wall time for the log lines. */
  readonly now?: (() => Date) | undefined;
  readonly pid?: number | undefined;
  /** This function gives the free memory of the system for the end line. The default is `os.freemem`. */
  readonly freeBytes?: (() => number) | undefined;
  /** This function records the end before `end`. A failed record does not stop the end. */
  readonly record?: ((end: LivenessEnd) => void) | undefined;
  /** This noun names the program in the lines, for example `site`. The default is `service`. */
  readonly owner?: string | undefined;
}

/** This handle is a probe that runs. */
export interface Probe {
  readonly heartbeat: Heartbeat;
  /** This function gives the wall time of the last answer, or null before the first answer. */
  readonly lastAnswer: () => Date | null;
  stop(): void;
}

/**
 * This function starts the probe on the heartbeat of the package. A miss writes a log line. The last miss of `rules.misses`
 * writes a line with the time of the last answer, and then the probe uses `end`.
 */
export const startProbe = (parts: ProbeParts): Probe => {
  const { url, running, log, end, ping = pingLiveness, rules = LIVENESS_RULES, clock, now = () => new Date(), pid = process.pid, freeBytes = freemem, record, owner = "service" } = parts;
  const grace = rules.startGraceMs ?? 0;
  const started = now();
  let last: Date | null = null;
  let ended = false;
  const since = (): string => (last ? `the last answer at ${last.toISOString()}` : `no answer since the start of the probe at ${started.toISOString()}`);
  const beat = heartbeat({
    interval: rules.intervalMs,
    timeout: rules.timeoutMs,
    misses: rules.misses,
    ping: async (signal) => {
      const ok = await ping(url, signal);
      if (ok) last = now();
      return ok;
    },
    // before the first answer, a miss counts only after the start grace: a cold start under paging is slow, not hung
    live: () => running() && (last !== null || now().getTime() - started.getTime() >= grace),
    onMiss: (count) => {
      if (count < rules.misses) log(`liveness: probe ${count} of ${rules.misses} of ${url} failed, ${since()}.`);
    },
    onDead: () => {
      if (ended) return;
      ended = true;
      const reason: LivenessEndReason = last === null ? "start-stall" : "hang";
      const free = freeBytes();
      const why = reason === "start-stall" ? `no answer in the start grace of ${durationWords(grace)} and after it` : "an answer, and then none";
      log(
        `liveness: ${rules.misses} probes of ${url} in sequence failed, ${since()}. The reason is ${reason} (${why}), with ${mib(free)} MB of free memory. The ${owner} (process ${pid}) ends now, and its service manager starts it again.`,
      );
      try {
        record?.({ pid, at: now().toISOString(), reason, lastAnswer: last?.toISOString() ?? null, freeBytes: free });
      } catch {
        // a record that fails does not stop the end
      }
      beat.stop();
      end();
    },
    ...(clock ? { clock } : {}),
  });
  return { heartbeat: beat, lastAnswer: () => last, stop: () => beat.stop() };
};

/** These facts make one heartbeat line. */
export interface HeartbeatFacts {
  readonly upS: number;
  readonly rssBytes: number;
  readonly heapBytes: number;
  readonly inFlight: number;
  readonly lateMs: number;
  /** This text comes after the facts of the process, for example the counts of a cache. */
  readonly more?: string | undefined;
}

/** This function gives the heartbeat line of the log. */
export const heartbeatLine = (facts: HeartbeatFacts): string => {
  const line = `heartbeat: up ${Math.round(facts.upS)} s, rss ${mib(facts.rssBytes)} MB, heap ${mib(facts.heapBytes)} MB, ${facts.inFlight} requests in flight, the line came ${Math.max(0, Math.round(facts.lateMs))} ms late.`;
  return facts.more === undefined ? line : `${line} ${facts.more}`;
};

/** This function gives the file of the end record of a log file: `<log>.liveness-end.json`. */
export const endFileOf = (logFile: string): string => `${logFile}.liveness-end.json`;

/** This function gives the end record in a file, or null when the file is missing or is not a record. */
export const readLastEnd = (file: string): LivenessEnd | null => {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object") return null;
  const end = value as Partial<LivenessEnd>;
  const good =
    Number.isInteger(end.pid) &&
    typeof end.at === "string" &&
    (end.reason === "start-stall" || end.reason === "hang") &&
    (end.lastAnswer === null || typeof end.lastAnswer === "string") &&
    typeof end.freeBytes === "number";
  return good ? (end as LivenessEnd) : null;
};

/** This function writes the end record. The worker uses it before the end, so it is one small synchronous write. */
export const writeLastEnd = (file: string, end: LivenessEnd): void => writeFileSync(file, `${JSON.stringify(end)}\n`);

/** This function gives the start line of a process: its pid, its start time and the last end by the check. */
export const startLine = (pid: number, startedAt: Date, lastEnd: LivenessEnd | null, owner = "service"): string => {
  const last =
    lastEnd === null
      ? "No end by the liveness check is on record."
      : `The last end by the liveness check: process ${lastEnd.pid} at ${lastEnd.at}, the reason ${lastEnd.reason}, with ${mib(lastEnd.freeBytes)} MB of free memory.`;
  return `liveness: the ${owner} (process ${pid}) started at ${startedAt.toISOString()}. ${last}`;
};

/** This data goes from the main thread to the worker of the probe. */
export interface LivenessWorkerData {
  readonly url: string;
  /** This path is the log file of the program. It is null for the standard error stream. */
  readonly logFile: string | null;
  /** This memory is shared: index 0 is 1 while the lifecycle runs, else 0. */
  readonly state: SharedArrayBuffer;
  readonly rules: LivenessRules;
  readonly owner: string;
}
