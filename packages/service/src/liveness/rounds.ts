// The data and the line of `watchRounds`, for the main thread and for its worker.

import { durationWords } from "./probe.ts";

/** This number is the default limit of one round, in ms. */
export const ROUND_LIMIT_MS = 600_000;

/** These fields are the data of the worker of `watchRounds`. */
export interface RoundWorkerData {
  readonly state: SharedArrayBuffer;
  readonly limitMs: number;
  readonly checkMs: number;
  readonly name: string;
  readonly logFile: string | null;
  readonly fd: 1 | 2;
}

/** This function gives the line of a round that passed its limit. */
export const roundLine = (name: string, startedAt: Date, limitMs: number, pid: number): string =>
  `${name}: a round started at ${startedAt.toISOString()} and passed its limit of ${durationWords(limitMs)}. The process ${pid} ends now. A child process of the round can stay.`;
