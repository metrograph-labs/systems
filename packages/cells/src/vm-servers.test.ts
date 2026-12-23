import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { IMAGE } from "./catalog.ts";
import { MONGO_IMAGE } from "./mongo/cells.ts";
import { PG_IMAGE } from "./pg/t01.ts";

// The guest of the VM tier starts its servers from a file of JSON, because its program does not import the cells. The
// file holds the images of the cells, thus one bump of a pin goes to the two places.
it("the servers of the VM tier are the pinned images of the cells", () => {
  const servers: unknown = JSON.parse(readFileSync(new URL("../../harness/vm/servers.json", import.meta.url), "utf8"));
  const etcd = /^FROM (\S+) AS etcd$/m.exec(readFileSync(new URL("../targets/etcd-lease/Dockerfile", import.meta.url), "utf8"))?.[1];
  expect(etcd).toMatch(/@sha256:[0-9a-f]{64}$/);
  expect(servers).toEqual({ redis: IMAGE, postgres: PG_IMAGE, etcd, mongodb: MONGO_IMAGE });
});
