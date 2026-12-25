// @mark1russell7/service/elected-sqlite: the disk of a voter, in a file of SQLite.
//
// A voter must not lose a vote or an entry that it answered for. Thus each write is one write transaction, and its commit
// is on the disk before the method returns, also when the connection has `synchronous` NORMAL.
//
// A voter that lost its disk must not come back with an empty one, because it can then give a second vote in a term. Thus
// the first disk and the later opens are two functions: `createVoterDisk` operates one time for each host of a group, and
// `openVoterDisk` throws for a file with no voter.
//
// Two programs with the same voter are two votes of one host. The file counts its opens, and a write of an older open throws.
//
// The entry loads only the portable part of `@mark1russell7/sqlite`: no `node:` module and no OpenTelemetry. The caller
// opens the connection and closes it.

import { isOk } from "@mark1russell7/optional";
import { decodeFields, decoderOf } from "@mark1russell7/optional/read";
import { migrate, readTransaction, type SqlConnection, syncedTransaction } from "@mark1russell7/sqlite/portable";
import type { VoterDisk, VoterEntry, VoterSnapshot } from "./voter.ts";

/**
 * The reasons that a file is not usable as the disk of a voter:
 *
 * - `absent`: the file has no voter of this group. A lost or an empty disk gives it.
 * - `present`: the file has a voter of this group before `createVoterDisk`.
 * - `other-process`: the voter in the file is of a different process, for example in a copy of a file.
 * - `opened-again`: a newer open has the disk, thus this one does not write.
 * - `broken`: the log or the snapshot in the file has a gap, a missing row or a value that is not an entry.
 */
export type VoterDiskProblem = "absent" | "present" | "other-process" | "opened-again" | "broken";

/** The error of a file that is not the disk of a voter. The field `code` has the reason. */
export class VoterDiskError extends Error {
  override readonly name = "VoterDiskError";
  readonly code: VoterDiskProblem;
  constructor(code: VoterDiskProblem, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

/** The options of `openVoterDisk`. */
export interface SqliteVoterDiskOptions<E> {
  /** This text names the group, as in the options of `openVoter`. A file can have the voters of many groups. */
  readonly group: string;
  /** This text names the process of the voter, as in the options of `openVoter`. */
  readonly process: string;
  /** This function reads the stored JSON value of an event, and throws for a value that is not one. For an arbiter, it is `parseAuthorityEvent`. */
  readonly parse: (value: unknown) => E;
}

/** The options of `createVoterDisk`. */
export interface NewVoterDiskOptions<E> extends SqliteVoterDiskOptions<E> {
  /** This list is the log that the group had before it had voters. Each voter has the same one. The default is no event. */
  readonly seed?: readonly E[] | undefined;
}

/**
 * The steps of the schema. `place` counts the entries of a group from 1. After a compaction, `service_voter_entry` has only the
 * entries behind the snapshot, and `service_voter_kept` has the earlier entries that still have an effect.
 */
const STEPS = [
  `CREATE TABLE service_voter (
    "group" TEXT PRIMARY KEY,
    process TEXT NOT NULL,
    term INTEGER NOT NULL,
    vote TEXT,
    head INTEGER NOT NULL,
    opens INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE service_voter_entry (
    "group" TEXT NOT NULL REFERENCES service_voter ("group"),
    place INTEGER NOT NULL,
    term INTEGER NOT NULL,
    event TEXT NOT NULL,
    PRIMARY KEY ("group", place)
  ) STRICT, WITHOUT ROWID;`,
  `CREATE TABLE service_voter_snapshot (
    "group" TEXT PRIMARY KEY REFERENCES service_voter ("group"),
    place INTEGER NOT NULL,
    term INTEGER NOT NULL,
    seed TEXT NOT NULL,
    voters TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE service_voter_kept (
    "group" TEXT NOT NULL REFERENCES service_voter ("group"),
    place INTEGER NOT NULL,
    term INTEGER NOT NULL,
    event TEXT NOT NULL,
    PRIMARY KEY ("group", place)
  ) STRICT, WITHOUT ROWID;`,
];

const count = decoderOf((value) => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined), "a whole count, 0 or more");
const text = decoderOf((value) => (typeof value === "string" ? value : undefined), "a text");
const textOrNull = decoderOf((value) => (typeof value === "string" ? { vote: value } : value === null ? { vote: undefined } : undefined), "a text or null");
const voterRow = decodeFields({ process: text, term: count, vote: textOrNull, head: count, opens: count });
const entryRow = decodeFields({ place: count, term: count, event: text });
const names = decoderOf((value) => {
  if (typeof value !== "string") return undefined;
  try {
    const list: unknown = JSON.parse(value);
    return Array.isArray(list) && list.every((each) => typeof each === "string") ? (list as readonly string[]) : undefined;
  } catch {
    return undefined;
  }
}, "a JSON list of texts");
const snapshotRow = decodeFields({ place: count, term: count, seed: text, voters: names });

const migrated = (db: SqlConnection): void => void migrate(db, STEPS, { part: "service-voter" });

const voterOf = (db: SqlConnection, group: string) => {
  const row = db.prepare('SELECT process, term, vote, head, opens FROM service_voter WHERE "group" = ?').get(group);
  if (row === undefined) return undefined;
  const read = voterRow(row);
  if (!isOk(read)) throw new VoterDiskError("broken", `the row of the voter of the group ${group} is not a voter`);
  return read.value;
};

/** This function gives the snapshot row of a group, or undefined before the first compaction. */
const snapshotOf = (db: SqlConnection, group: string) => {
  const row = db.prepare('SELECT place, term, seed, voters FROM service_voter_snapshot WHERE "group" = ?').get(group);
  if (row === undefined) return undefined;
  const read = snapshotRow(row);
  if (!isOk(read)) throw new VoterDiskError("broken", `the row of the snapshot of the group ${group} is not a snapshot`);
  return read.value;
};

const add = <E>(db: SqlConnection, group: string, after: number, entries: readonly VoterEntry<E>[]): void => {
  const insert = db.prepare('INSERT INTO service_voter_entry ("group", place, term, event) VALUES (?, ?, ?, ?)');
  for (const [at, entry] of entries.entries()) insert.run(group, after + at + 1, entry.term, JSON.stringify(entry.event));
};

/**
 * This function opens the disk of a voter in a connection of `@mark1russell7/sqlite`. The newest open has the disk: each
 * write of an older one throws a `VoterDiskError` with the code `opened-again`.
 *
 * - The function throws a `VoterDiskError` for a file with no voter of the group. Do not make a new disk for the same
 *   process name then. The host lost its votes, thus it needs a new name in the group.
 * - Do not restore the file from a copy: the copy does not have the newest vote.
 * - A write that throws, for example on a full disk, changes nothing, and the voter sends no answer.
 *
 * @param db - The connection. The function does not close it.
 * @param options - The group, the process and the parse of an event.
 */
export const openVoterDisk = <E>(db: SqlConnection, options: SqliteVoterDiskOptions<E>): VoterDisk<E> => {
  const { group, process, parse } = options;
  migrated(db);
  const mine = syncedTransaction(db, () => {
    const voter = voterOf(db, group);
    if (voter === undefined) throw new VoterDiskError("absent", `the file has no voter of the group ${group}, thus the process ${process} lost its votes or never had a disk`);
    if (voter.process !== process) throw new VoterDiskError("other-process", `the voter of the group ${group} in the file is ${voter.process}, not ${process}`);
    db.prepare('UPDATE service_voter SET opens = opens + 1 WHERE "group" = ?').run(group);
    return voter.opens + 1;
  });
  /** One write on the disk. An older open writes nothing. */
  const write = (work: (head: number) => void): void =>
    syncedTransaction(db, () => {
      const voter = voterOf(db, group);
      if (voter?.opens !== mine) throw new VoterDiskError("opened-again", `a newer open has the disk of the voter ${process} of the group ${group}`);
      work(voter.head);
    });
  /** This function reads an entry whose place is permitted. `expected` is the text of the place in the error. */
  const entryOf = (row: unknown, isPlace: (place: number) => boolean, expected: string) => {
    const read = entryRow(row);
    if (!isOk(read) || !isPlace(read.value.place)) throw new VoterDiskError("broken", `the log of the group ${group} has no entry at the place ${expected}`);
    const { place, term } = read.value;
    try {
      return { place, term, event: parse(JSON.parse(read.value.event)) };
    } catch (cause) {
      throw new VoterDiskError("broken", `the entry ${place} of the group ${group} is not an event`, { cause });
    }
  };
  const loadSnapshot = (): VoterSnapshot<E> | undefined => {
    const row = snapshotOf(db, group);
    if (row === undefined) return undefined;
    const { place: index, term, seed, voters } = row;
    const kept = db.prepare('SELECT place, term, event FROM service_voter_kept WHERE "group" = ? ORDER BY place').all(group);
    return { index, term, seed, voters, entries: kept.map((each) => entryOf(each, (place) => place > 0 && place <= index, `${index} or before it`)) };
  };
  return {
    load: () =>
      readTransaction(db, () => {
        const voter = voterOf(db, group);
        const snapshot = loadSnapshot();
        const base = snapshot?.index ?? 0;
        const rows = db.prepare('SELECT place, term, event FROM service_voter_entry WHERE "group" = ? ORDER BY place').all(group);
        const entries = rows.map((row, at): VoterEntry<E> => {
          const { term, event } = entryOf(row, (place) => place === base + at + 1, String(base + at + 1));
          return { term, event };
        });
        if (voter?.head !== base + entries.length) throw new VoterDiskError("broken", `the log of the group ${group} ends at the place ${base + entries.length}, not ${String(voter?.head)}`);
        return { term: voter.term, vote: voter.vote.vote, entries, ...(snapshot === undefined ? {} : { snapshot }) };
      }),
    vote: (term, vote) => write(() => void db.prepare('UPDATE service_voter SET term = ?, vote = ? WHERE "group" = ?').run(term, vote ?? null, group)),
    write: (after, entries) =>
      write((head) => {
        if (after > head) throw new RangeError(`the log of the group ${group} has ${head} entries, thus no entry goes behind the place ${after}`);
        const base = snapshotOf(db, group)?.place ?? 0;
        if (after < base) throw new RangeError(`the log of the group ${group} has a snapshot up to the place ${base}, thus no entry goes behind the place ${after}`);
        db.prepare('DELETE FROM service_voter_entry WHERE "group" = ? AND place > ?').run(group, after);
        add(db, group, after, entries);
        db.prepare('UPDATE service_voter SET head = ? WHERE "group" = ?').run(after + entries.length, group);
      }),
    compact: ({ index, term, seed, voters, entries }, rest) =>
      write((head) => {
        if (rest && index > head) throw new RangeError(`the log of the group ${group} has ${head} entries, thus a snapshot up to ${index} has no rest`);
        db.prepare('DELETE FROM service_voter_entry WHERE "group" = ? AND place <= ?').run(group, rest ? index : head);
        db.prepare('DELETE FROM service_voter_kept WHERE "group" = ?').run(group);
        const insert = db.prepare('INSERT INTO service_voter_kept ("group", place, term, event) VALUES (?, ?, ?, ?)');
        for (const each of entries) insert.run(group, each.place, each.term, JSON.stringify(each.event));
        db.prepare(
          'INSERT INTO service_voter_snapshot ("group", place, term, seed, voters) VALUES (?, ?, ?, ?, ?) ON CONFLICT ("group") DO UPDATE SET place = excluded.place, term = excluded.term, seed = excluded.seed, voters = excluded.voters',
        ).run(group, index, term, seed, JSON.stringify(voters));
        if (!rest) db.prepare('UPDATE service_voter SET head = ? WHERE "group" = ?').run(index, group);
      }),
  };
};

/**
 * This function makes the first disk of a voter and opens it. Call it one time for each host, when the group starts. Each
 * later start of the host calls `openVoterDisk`. The function throws a `VoterDiskError` with the code `present` for a file
 * that has a voter of the group, and it changes nothing then.
 *
 * @param db - The connection. The function does not close it.
 * @param options - The group, the process, the parse of an event and the seed.
 */
export const createVoterDisk = <E>(db: SqlConnection, options: NewVoterDiskOptions<E>): VoterDisk<E> => {
  const { group, process, seed = [] } = options;
  migrated(db);
  syncedTransaction(db, () => {
    if (voterOf(db, group) !== undefined) throw new VoterDiskError("present", `the file has a voter of the group ${group}, thus open it with openVoterDisk`);
    db.prepare('INSERT INTO service_voter ("group", process, term, vote, head, opens) VALUES (?, ?, 0, NULL, ?, 0)').run(group, process, seed.length);
    add(db, group, 0, seed.map((event) => ({ term: 0, event })));
  });
  return openVoterDisk(db, options);
};
