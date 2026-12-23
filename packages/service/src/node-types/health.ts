// The node type of the health of a graph (SYS-178): the probe routes of the graph and of each node. Its mount stays to the
// close of the server, because a probe must see that a service stops.

import type { NodeReport, NodeType, Slot } from "../graph-runner/types.ts";
import { defineType, slot } from "../graph-runner/types.ts";
import { pathOf } from "../http/transport.ts";
import type { HttpHost } from "./http.ts";

/** The config of a `graph-health` node. */
export interface GraphHealthConfig {
  /** This path has the readiness of the graph, and `<path>/<node>` has the readiness of a node. The default is `/readiness`. */
  readonly readiness?: string | undefined;
  /** This path has the liveness of the graph, and `<path>/<node>` has the liveness of a node. The default is `/liveness`. */
  readonly liveness?: string | undefined;
  /**
   * With `any`, the graph is ready when one source or more is ready: the other sources refuse their own work. With `all`, each
   * source must be ready. The default is `any`.
   */
  readonly sources?: "any" | "all" | undefined;
}

/** The slots of a `graph-health` node: its server. */
export interface GraphHealthSlots {
  readonly [name: string]: Slot;
  readonly host: Slot<HttpHost, { readonly kind: "http-host" }>;
}

/** The answer of a probe route for one node, as JSON. The age of a cause is in milliseconds. */
export interface NodeProbe {
  readonly node: string;
  readonly phase: NodeReport["phase"];
  readonly health: NodeReport["health"];
  readonly alive: boolean;
  readonly because: ReadonlyArray<{ readonly node: string; readonly check: string; readonly path: readonly string[]; readonly age: number }>;
}

const probeOf = ({ node, phase, health, alive, because }: NodeReport, now: number): NodeProbe => ({
  node,
  phase,
  health,
  alive,
  because: because.map(({ since, ...reason }) => ({ ...reason, age: Math.round(now - since) })),
});

/**
 * This function makes the type `graph-health`. A probe of a node that is not ready gets 503 and each cause, with the path of
 * dependencies to it. The answer has the names of the checks, and not the texts of their errors.
 */
export const graphHealthType = (): NodeType<GraphHealthConfig, null, GraphHealthSlots> =>
  defineType<GraphHealthConfig, null, GraphHealthSlots>({
    type: "graph-health",
    role: "view",
    description: "The probe routes of a graph and of each node.",
    slots: { host: slot<HttpHost>()({ kind: "http-host", description: "The server of the probe routes." }) },
    config: {
      type: "object",
      properties: { readiness: { type: "string", pattern: "^/.*[^/]$" }, liveness: { type: "string", pattern: "^/.*[^/]$" }, sources: { enum: ["any", "all"] } },
      additionalProperties: false,
    },
    create: () => null,
    start({ config, deps, clock, health, nodes, scope }) {
      const routes = [
        { base: config.readiness ?? "/readiness", passes: ({ ready }: NodeReport): boolean => ready },
        { base: config.liveness ?? "/liveness", passes: ({ alive }: NodeReport): boolean => alive },
      ];
      const reports = (): NodeReport[] => nodes.map((id) => health(id)!);
      const graph = (passes: (report: NodeReport) => boolean, readiness: boolean): boolean => {
        const all = reports();
        if (!readiness) return all.every(passes);
        const sources = all.filter(({ role }) => role === "source");
        // a graph with no source has no work to refuse, thus each of its nodes counts
        if (sources.length === 0) return all.every(passes);
        return config.sources === "all" ? sources.every(passes) : sources.some(passes);
      };
      const off = deps.host.mount(
        (req, res) => {
          const path = pathOf(req.url);
          const route = routes.find(({ base }) => path === base || path.startsWith(`${base}/`));
          if (route === undefined || (req.method !== "GET" && req.method !== "HEAD")) return false;
          const now = clock.now();
          const reply = (status: number, body: unknown): boolean => {
            const text = JSON.stringify(body);
            res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "content-length": String(Buffer.byteLength(text)) });
            res.end(req.method === "HEAD" ? undefined : text);
            return true;
          };
          if (path === route.base) return reply(graph(route.passes, route === routes[0]) ? 200 : 503, { nodes: reports().map((report) => probeOf(report, now)) });
          const id = named(path.slice(route.base.length + 1));
          const report = id === null ? null : health(id);
          return report === null ? reply(404, { error: "the graph has no node of this name" }) : reply(route.passes(report) ? 200 : 503, probeOf(report, now));
        },
        { until: "close transports" },
      );
      scope.defer(off);
    },
  });

/** This function decodes the name of a node in a path, or it gives null for a wrong percent-encoding. */
const named = (text: string): string | null => {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
};
