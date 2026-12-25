// @mark1russell7/service/authority-sqlite: the log of the arbiter of a lease, in a file of SQLite.
//
// The log is a typed event log of `@mark1russell7/sqlite`, which is an optional peer. Two processes of an arbiter on one
// machine open the same file. Each append is one write transaction, and the check of the epoch is in it. Thus the log
// keeps one writer in each epoch, also when two processes write at the same time.
//
// The state of an arbiter is the fold of all its events. Thus a log with a removed event is not a log of an arbiter: the
// open of such a log fails, and the message names the cause.
//
// The entry loads only the portable part of `@mark1russell7/sqlite`: no `node:` module and no OpenTelemetry. The caller
// opens the connection and closes it.

import { isOk } from "@mark1russell7/optional";
import { type Decoder, decodeFields, decodeOneOf, decoderOf, decodeRecord, isRecord, pathText } from "@mark1russell7/optional/read";
import { type EventLog, eventLog, type SqlConnection } from "@mark1russell7/sqlite/portable";
import type { AuthorityEvent, AuthorityLog, EpochReason } from "./authority.ts";

/** The reasons that a log of SQLite is not usable as the log of an arbiter. */
export type AuthorityLogProblem = "pruned" | "redacted" | "not-an-event";

/** The error of a log that is not the log of an arbiter. The field `code` has the reason. */
export class AuthorityLogError extends Error {
  override readonly name = "AuthorityLogError";
  readonly code: AuthorityLogProblem;
  constructor(code: AuthorityLogProblem, message: string) {
    super(message);
    this.code = code;
  }
}

/** The options of `sqliteAuthorityLog`. */
export interface SqliteAuthorityLogOptions {
  /** This value is the table of the log. The default is `authority`. A file can have many logs in different tables. */
  readonly table?: string | undefined;
}

const string = decoderOf((value) => (typeof value === "string" ? value : undefined), "a text");
const count = decoderOf((value) => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined), "a whole count, 0 or more");
const epoch = decoderOf((value) => (Number.isSafeInteger(value) && (value as number) >= 1 ? (value as number) : undefined), "a whole count, 1 or more");
/** This decoder examines each amount of a size. A value that is not a record gives the error of the record. */
const amounts: Decoder<unknown> = (value) => (isRecord(value) ? decodeFields(Object.fromEntries(Object.keys(value).map((name) => [name, count]))) : decodeRecord)(value);
const REASONS: readonly EpochReason[] = ["start", "restart", "promote", "elected"];

/** The fields that each event has. */
const BASE = { id: string, at: string, lease: string, epoch, writer: string };
const CLAIM = decodeFields({ ...BASE, job: string, owner: string });
/** This decoder examines each name of a list of voters. A value that is not a list gives the error of the list. */
const names: Decoder<unknown> = (value) => (Array.isArray(value) ? decodeFields(Object.fromEntries(value.map((_, at) => [at, string])))({ ...value }) : LIST(value));
const LIST = decoderOf((value) => (Array.isArray(value) ? value : undefined), "a list of names");

/** The decoder of each type of event. The type comes first, because it gives the other fields. */
const EVENTS: Readonly<Record<AuthorityEvent["type"], Decoder<unknown>>> = {
  epoch: decodeFields({ ...BASE, reason: decodeOneOf(REASONS, "a reason of an epoch") }),
  grant: decodeFields({ ...BASE, split: string, child: string, size: amounts }),
  claim: CLAIM,
  release: CLAIM,
  voters: decodeFields({ ...BASE, voters: names }),
};
const TYPE = decodeFields({ type: decodeOneOf(Object.keys(EVENTS) as AuthorityEvent["type"][], "a type of an event of an arbiter") });

/** This function gives the value of a decoder, or throws the error of the first bad field. */
const valueOf = <T>(decoder: Decoder<T>, value: unknown): T => {
  const result = decoder(value);
  if (isOk(result)) return result.value;
  const { path, expected, found } = result.error;
  throw new AuthorityLogError("not-an-event", `a stored value is not an event of an arbiter: ${pathText(path)} is ${found}, not ${expected}`);
};

/**
 * This function reads a stored JSON value as an event of an arbiter. It gives the same value, thus its JSON text does not
 * change. It throws an `AuthorityLogError` for a value that is not an event, with the path of the first bad field.
 */
export const parseAuthorityEvent = (value: unknown): AuthorityEvent => {
  const { type } = valueOf(TYPE, value);
  valueOf(EVENTS[type], value);
  return value as AuthorityEvent;
};

const removed = (code: "pruned" | "redacted", table: string): AuthorityLogError =>
  new AuthorityLogError(code, `the log ${table} has ${code} events, thus it does not give the state of an arbiter`);

/**
 * This function opens the log of an arbiter in a table of a connection of `@mark1russell7/sqlite`. Many arbiters can use
 * one log, because each event names its lease.
 *
 * - Open the connection with `openDatabase` and a `busyTimeoutMs`. Then a process waits for the write of another process.
 * - An append that throws, for example on a full disk, writes nothing. The next append operates again, with no new open.
 *   The arbiter folds only the events that the log gives, thus its state has no event of the failed write.
 * - The function throws an `AuthorityLogError` for a log with a prune or a redaction.
 *
 * @param db - The connection. The function does not close it.
 * @param options - The table of the log.
 */
export const sqliteAuthorityLog = (db: SqlConnection, options: SqliteAuthorityLogOptions = {}): AuthorityLog => {
  const table = options.table ?? "authority";
  const log: EventLog<AuthorityEvent> = eventLog(db, { table, parse: parseAuthorityEvent });
  if (log.prunes().length > 0) throw removed("pruned", table);
  if (log.redactions().length > 0) throw removed("redacted", table);
  return {
    append: (event, accept) => {
      const appended = (() => {
        try {
          return log.append(event, accept);
        } catch (error) {
          // a log whose rollback did not end stays broken, and `recover` throws that error
          log.recover();
          throw error;
        }
      })();
      if (appended.kind === "pruned" || appended.kind === "redacted") throw removed(appended.kind, table);
      return appended;
    },
    entries: (read) => log.entries(read),
    head: () => log.head(),
  };
};
