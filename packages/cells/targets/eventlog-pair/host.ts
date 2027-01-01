// host --file PATH --limit MS [--replica URL]
//
// One host of the event log on two hosts, with its own process and its own SQLite file. The program
// pair.ts starts three of them. The log, its replica, its fence and its checks are the published code
// of @procedures/eventlog, and this file only gives them HTTP on a port of this computer.
// The host prints {"port":N} when it listens. With `--replica` it starts as the primary of the log and
// sends its rows to that address. Without it the host is a replica.
//
// - GET /state gives the epoch and the count of events in the file of the host.
// - POST /append { type, n, time } appends the event `n`. It answers { kind }, or 503 with { code }.
// - POST /apply takes one batch of rows from a primary.
// - POST /promote { replica } makes a replica the primary, with a new host as its replica.
// - POST /present { events } gives how many of these events the file has. Only a primary answers it.
//
// Each answer closes its connection. Thus a host that stops leaves no open connection that a later
// call would use, and each call of the lab sees the state of its own moment.

import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { parseArgs } from "node:util";
import { openDatabase } from "@mark1russell7/sqlite";
import { buildEvent, decodeCatalogEntry, openReplica, openReplicatedLog, ReplicaError } from "@procedures/eventlog";
import type { EventEnvelope, EventTypeEntry, ReplicaBatch, ReplicatedLog } from "@procedures/eventlog";
import { replicaPort } from "@procedures/eventlog/procedures";
import type { ReplicaClient } from "@procedures/eventlog/procedures";

/** This type names one event of the lab: its event type, its number and the time of its fact. */
interface Fact {
  readonly type: string;
  readonly n: number;
  readonly time: string;
}

/** This id is the id of the log. The hosts of one log share it. */
const LOG = "pair";

/** This appender is the producer of each event. */
const WRITER = { producer: "writer", authtype: "service", authid: "writer" };

/** This function gives the value of a good result, and it throws on an error. */
const good = <T>(result: { readonly tag: "ok"; readonly value: T } | { readonly tag: "err"; readonly error: unknown }): T => {
  if (result.tag === "err") throw new Error(`a bad event or catalog entry: ${JSON.stringify(result.error)}`);
  return result.value;
};

/** This function gives the catalog entry of a type with a durability. The name of the type is the name of its durability. */
const entryOf = (durability: "replica" | "file"): EventTypeEntry =>
  good(
    decodeCatalogEntry({
      type: `lab.${durability}`,
      title: `An event with the durability ${durability}`,
      description: "The writer of the lab sends one event for each number.",
      owner: "lab",
      key: ["data.n"],
      versions: [{ version: 1, schema: { type: "object", required: ["n"] }, started: "2026-01-02" }],
      scope: { rule: "workspace" },
      producers: [{ id: "writer", sources: ["/lab/writer"] }],
      options: { durability: { option: durability } },
    }),
  );

/** This catalog has one type that waits for the replica, and one type that waits only for the file. */
const CATALOG = [entryOf("replica"), entryOf("file")];

/** This function gives the event of a fact. The same fact gives the same id on each host. */
const eventOf = ({ type, n, time }: Fact): EventEnvelope =>
  good(buildEvent(CATALOG.find((entry) => entry.type === `lab.${type}`)!, { source: "/lab/writer", schemaversion: 1, time, workspace: "lab", subject: `event/${n}`, data: { n } }));

const { values } = parseArgs({ options: { file: { type: "string" }, limit: { type: "string" }, replica: { type: "string" } } });
const db = openDatabase(values.file!);
const shared = { db, catalog: CATALOG, now: Date.now };

/** This function opens the log of this file as the primary, with the replica at an address. */
const primaryOf = (replica: string): ReplicatedLog => {
  const client: ReplicaClient = {
    async call<TReq, TRes>(_method: unknown, batch: TReq, options?: { readonly signal?: AbortSignal | undefined }): Promise<TRes> {
      const answer = await fetch(`${replica}/apply`, { method: "POST", body: JSON.stringify(batch), signal: options?.signal ?? null });
      if (!answer.ok) throw new Error(`the replica answered ${answer.status}`);
      return (await answer.json()) as TRes;
    },
  };
  return openReplicatedLog({ ...shared, newLogId: () => LOG, replica: replicaPort(client, { timeoutMs: Number(values.limit) }) });
};

let primary = values.replica === undefined ? undefined : primaryOf(values.replica);
const copy = values.replica === undefined ? openReplica(shared, LOG) : undefined;

/** This function gives the primary. A call that only a primary answers is an error on a replica. */
const asPrimary = (): ReplicatedLog => {
  if (primary === undefined) throw new Error("this host is a replica");
  return primary;
};

/** This function gives the JSON of the body of a request. */
const bodyOf = async <T>(request: IncomingMessage): Promise<T> => JSON.parse(Buffer.concat(await request.toArray()).toString("utf8")) as T;

/** These are the calls of a host: the path, and the answer to its body. */
const CALLS: Readonly<Record<string, (request: IncomingMessage) => unknown>> = {
  "/state": () => ({ epoch: primary?.epoch ?? copy!.epoch(), events: copy?.position() ?? primary!.shipped() }),
  "/append": async (request) => {
    const [result] = await asPrimary().append([eventOf(await bodyOf<Fact>(request))], WRITER);
    return { kind: result!.kind };
  },
  "/apply": async (request) => copy!.apply(await bodyOf<ReplicaBatch>(request)),
  "/promote": async (request) => {
    const { replica } = await bodyOf<{ readonly replica: string }>(request);
    const epoch = copy!.promote();
    primary = primaryOf(replica);
    return { epoch };
  },
  "/present": async (request) => {
    const { events } = await bodyOf<{ readonly events: readonly Fact[] }>(request);
    const found = await Promise.all(events.map(async (fact) => (await asPrimary().get(eventOf(fact).id)) !== undefined));
    return { count: found.filter(Boolean).length };
  },
};

/** This function gives the status and the body of an answer. An error of the log has its code. */
const answerOf = async (request: IncomingMessage): Promise<readonly [number, unknown]> => {
  const call = CALLS[request.url ?? ""];
  if (call === undefined) return [404, { code: "NO_SUCH_CALL" }];
  try {
    return [200, await call(request)];
  } catch (error) {
    if (error instanceof ReplicaError) return [503, { code: error.code }];
    return [500, { code: "FAILED", message: String(error) }];
  }
};

const server = createServer((request, response) => {
  void answerOf(request).then(([status, body]) => {
    response.writeHead(status, { "content-type": "application/json", connection: "close" });
    response.end(JSON.stringify(body));
  });
});
server.listen(0, "127.0.0.1", () => process.stdout.write(`${JSON.stringify({ port: (server.address() as AddressInfo).port })}\n`));
