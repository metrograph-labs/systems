import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { IMAGES, etcdAcquire, etcdKeys, etcdPut } from "../vm/guest-kit.ts";
import { VM_SUBJECTS } from "./vm-faults.ts";

const text = (value: unknown): string => Buffer.from(String(value), "base64").toString("utf8");

/** A fake of the JSON gateway of etcd: one map of keys, a compare of the create revision, and a count of the grants. */
const gateway = async (): Promise<{ readonly server: Server; readonly base: string; readonly store: Map<string, string>; readonly grants: () => number }> => {
  const store = new Map<string, string>();
  let grants = 0;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Readonly<Record<string, never>>;
      const reply = (status: number, value: unknown): void => void response.writeHead(status).end(JSON.stringify(value));
      if (request.url === "/v3/kv/put") {
        store.set(text(body["key"]), text(body["value"]));
        return reply(200, {});
      }
      if (request.url === "/v3/kv/range") {
        const [from, to] = [text(body["key"]), text(body["range_end"])];
        const kvs = [...store.keys()].filter((key) => key >= from && key < to).map((key) => ({ key: Buffer.from(key).toString("base64") }));
        // the gateway leaves an empty list out of its reply
        return reply(200, kvs.length === 0 ? { header: {} } : { kvs });
      }
      if (request.url === "/v3/lease/grant") return reply(200, { ID: String(++grants) });
      if (request.url === "/v3/kv/txn") {
        const [{ request_put: put }] = body["success"] as unknown as readonly [{ readonly request_put: { readonly key: string; readonly value: string } }];
        const key = text(put.key);
        // the gateway leaves a false value out of its reply
        if (store.has(key)) return reply(200, { header: {} });
        store.set(key, text(put.value));
        return reply(200, { succeeded: true });
      }
      return reply(404, { error: "no path" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, store, grants: () => grants };
};

describe("the clients of the guest", () => {
  const servers: Server[] = [];
  const open = async () => {
    const made = await gateway();
    servers.push(made.server);
    return made;
  };
  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      server.close();
    }
  });

  it("has a pinned image for the server of each subject", () => {
    for (const { server } of VM_SUBJECTS) expect(IMAGES[server]).toMatch(/@sha256:[0-9a-f]{64}$/);
  });

  it("reads the keys of a prefix, and no key after it", async () => {
    const { base, store } = await open();
    expect(await etcdKeys(base, "write:")).toEqual([]);
    for (const key of ["write:0", "write:17"]) await etcdPut(base, key);
    store.set("write;", "after the prefix");
    store.set("writ", "before the prefix");
    expect(await etcdKeys(base, "write:")).toEqual(["0", "17"]);
  });

  it("gives a lease to one client only, and grants one lease for each client", async () => {
    const { base, grants } = await open();
    const [holder, contender] = [etcdAcquire(base, "key", "holder", 10_000), etcdAcquire(base, "key", "contender", 10_000)];
    expect(await holder()).toBe(true);
    expect(await contender()).toBe(false);
    expect(await contender()).toBe(false);
    expect(grants()).toBe(2);
  });

  it("throws with the status when the gateway refuses a request", async () => {
    const { base } = await open();
    await expect(etcdPut(`${base}/none`, "key")).rejects.toThrow("etcd gave 404 for kv/put");
  });
});
