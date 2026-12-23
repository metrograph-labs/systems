// The node types of the edge of a service in Node: an HTTP server, and one route on it (SYS-173). The server is a transport
// of the entry `/http`, thus the count of its work, its drain and its close are the same as in a service of `run()`. The
// table of the routes is in the server: a route that is not ready answers 503 with `Retry-After`, and not 404.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, ListenOptions } from "node:net";
import type { JsonSchema } from "@mark1russell7/optional/schema";
import type { Clock } from "../clock.ts";
import type { Health } from "../health.ts";
import type { HttpKnobs, HttpTransport, MountContext, MountOptions, RequestHandler, UpgradeHandler, UpgradeMatch } from "../http/transport.ts";
import { httpTransport, pathOf } from "../http/transport.ts";
import type { Lifecycle } from "../lifecycle.ts";
import type { NodeType, Slot, SlotSpec } from "../graph-runner/types.ts";
import { defineType, EXTENT_SCHEMA, QUANTITY_SCHEMA, slot } from "../graph-runner/types.ts";
import type { CompiledPattern } from "../routes.ts";
import { compilePattern, patternProblems } from "../routes.ts";
import type { Scope } from "../scope.ts";

/** The config of an `http-server` node: where it listens, and the knobs of its transport. */
export interface HttpServerConfig {
  /** This address is the address of the listener. The default of Node is each address of the host. */
  readonly host?: string | undefined;
  /** This port is the port of the listener. The port 0 lets the system pick one: `host.address` then gives it. */
  readonly port: number;
  readonly knobs: HttpKnobs;
}

/** A route entry is one route in the table of a server. */
export interface HostedRoute {
  readonly methods: readonly string[];
  /** This text is the template of the path, for example `/orders/:id`. */
  readonly path: string;
  answer(req: IncomingMessage, res: ServerResponse, params: Readonly<Record<string, string>>, context: MountContext): Promise<void> | void;
}

/** An HTTP host is the value of an `http-server` node. Its dependents put their routes and their mounts on it before it listens. */
export interface HttpHost {
  readonly transport: HttpTransport;
  /** This address is the address of the listener, or null before it listens. */
  readonly address: AddressInfo | string | null;
  /**
   * This method puts a route in the table, by the id of its node. It takes the place of an older route of the node. The
   * function that it gives closes the route: the path then answers 503 with `Retry-After` until the node puts a new route.
   */
  route(node: string, route: HostedRoute): () => void;
  /** This method adds a request handler after the routes, as `mount` of the transport does. */
  mount(handler: RequestHandler, options?: MountOptions): () => void;
  /** This method adds an upgrade handler, as `upgrade` of the transport does. */
  upgrade(match: UpgradeMatch, handler: UpgradeHandler, options?: MountOptions): () => void;
}

const HTTP_KNOBS_SCHEMA: JsonSchema = {
  type: "object",
  properties: { server_idle_close: EXTENT_SCHEMA, server_idle_sweep_interval: EXTENT_SCHEMA, server_retry_after: QUANTITY_SCHEMA, server_listen_backlog: QUANTITY_SCHEMA },
  required: ["server_idle_close", "server_idle_sweep_interval", "server_retry_after"],
  additionalProperties: EXTENT_SCHEMA,
};

/** This function gives the lifecycle that a transport of a node reads: its scope and its rule of keep-alive. A node has no controllers. */
export const nodeLifecycle = (scope: Scope, keepAlive: () => boolean): Lifecycle => {
  const none = (): never => {
    throw new Error("a node of a graph has no controllers and no health of a service: use the dependencies of the node");
  };
  return {
    health: { verdict: none, probe: none, metrics: none, subscribe: none, forceFail: none, drain: none, stop: none } as Health,
    state: "running",
    exitCode: null,
    errors: [],
    started: Promise.resolve(),
    done: new Promise<number>(() => {}),
    scope,
    signal: scope.signal,
    shutdown: none,
    request: none,
    inFlight: () => 0,
    keepAlive,
  };
};

interface TableRoute {
  readonly route: HostedRoute;
  readonly pattern: CompiledPattern;
  /** This flag tells that the path has no parameter: an exact path comes before each pattern. */
  readonly exact: boolean;
  open: boolean;
}

const plain = (res: ServerResponse, status: number, body: string, headers: Readonly<Record<string, string>> = {}): void => {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "content-length": String(Buffer.byteLength(body)), ...headers });
  res.end(body);
};

/** This function decodes the parameters of a path. It gives null for a parameter that is not a valid percent-encoding. */
const decoded = (params: Readonly<Record<string, string>>): Record<string, string> | null => {
  try {
    return Object.fromEntries(Object.entries(params).map(([name, text]) => [name, decodeURIComponent(text)]));
  } catch {
    return null;
  }
};

/** This function makes the table of the routes of a server, and its handler. */
const routeTable = (): { readonly put: HttpHost["route"]; readonly handler: RequestHandler } => {
  const table = new Map<string, TableRoute>();
  const matches = (path: string): Array<{ readonly entry: TableRoute; readonly params: Readonly<Record<string, string>> }> => {
    const found = [...table.values()].flatMap((entry) => {
      const match = entry.pattern.match(path);
      return match === null ? [] : [{ entry, params: match.params }];
    });
    return found.sort((a, b) => Number(b.entry.exact) - Number(a.entry.exact));
  };
  return {
    put(node, route) {
      const entry: TableRoute = { route, pattern: compilePattern(route.path), exact: !/[:*]/.test(route.path), open: true };
      table.set(node, entry);
      return () => {
        // the path stays in the table: a client then gets a retryable answer, and not a 404
        entry.open = false;
      };
    },
    handler: async (req, res, context) => {
      const found = matches(pathOf(req.url));
      if (found.length === 0) return false;
      const method = req.method ?? "GET";
      const taken = found.find(({ entry }) => entry.route.methods.includes(method));
      if (taken === undefined) {
        const allow = [...new Set(found.flatMap(({ entry }) => entry.route.methods))].sort().join(", ");
        plain(res, 405, "Method Not Allowed", { allow });
        return true;
      }
      context.routed?.(taken.entry.route.path);
      const params = decoded(taken.params);
      // the transport adds Retry-After to each 503
      if (!taken.entry.open) plain(res, 503, "Service Unavailable");
      else if (params === null) plain(res, 400, "Bad Request");
      else await taken.entry.route.answer(req, res, params, context);
      return true;
    },
  };
};

/** The options of the type `http-server`. */
export interface HttpServerTypeOptions {
  /** This function makes the server of a node. The default is `createServer` of `node:http`, with no options. */
  readonly server?: ((config: HttpServerConfig, clock: Clock) => Server) | undefined;
}

/**
 * This function makes the type `http-server`. A node of the type gives an `HttpHost`, of the kind `http-host`. The host
 * listens at the step `open`, after the start of each node, thus no early request finds a path without its route.
 */
export const httpServerType = (options: HttpServerTypeOptions = {}): NodeType<HttpServerConfig, HttpHost, Readonly<Record<never, SlotSpec>>> =>
  defineType<HttpServerConfig, HttpHost>({
    type: "http-server",
    role: "host",
    description: "An HTTP server that listens after its routes are ready.",
    provides: ["http-host"],
    config: {
      type: "object",
      properties: { host: { type: "string", minLength: 1 }, port: { type: "integer", minimum: 0, maximum: 65_535 }, knobs: HTTP_KNOBS_SCHEMA },
      required: ["port", "knobs"],
      additionalProperties: false,
    },
    create({ id, config, clock, logger, admit }) {
      const server = options.server?.(config, clock) ?? createServer();
      const listen: ListenOptions = { port: config.port, ...(config.host === undefined ? {} : { host: config.host }) };
      const transport = httpTransport(server, config.knobs, {
        listen,
        clock,
        keepAlive: () => admit().ok,
        onError: (error) => logger.log("error", "the handler of a request failed", { node: id, error }),
      });
      const table = routeTable();
      transport.mount(table.handler);
      return {
        transport,
        get address() {
          return server.address();
        },
        route: table.put,
        mount: transport.mount,
        upgrade: transport.upgrade,
      };
    },
    open: ({ id, value, scope, signal, admit, loopMetrics, callContext }) =>
      value.transport.start(signal, nodeLifecycle(scope, () => admit().ok), { name: id, kind: "server", loopMetrics, callContext }),
    close: ({ value }) => value.transport.stopIntake(),
    drain: ({ value, deadline, signal }) => value.transport.drain(deadline, signal),
    stop: ({ value }) => value.transport.close(),
  });

/** The config of an `http-route` node. */
export interface HttpRouteConfig {
  /** This method, or these methods, are the methods that the route takes. */
  readonly method: string | readonly string[];
  /** This path is a template: `:name` matches one part of a path, and `*` matches each text. */
  readonly path: string;
}

/** The facts of one request that the handler of a route gets, beside the dependencies of the node. */
export interface HttpRouteEvent {
  readonly request: IncomingMessage;
  /** A handler can write its answer on this response. It then gives no value. */
  readonly response: ServerResponse;
  /** The decoded texts of the `:name` parts of the path. */
  readonly params: Readonly<Record<string, string>>;
  readonly url: URL;
  /** This scope is the scope of the request. Its signal aborts at the drain and at the deadline of the caller. */
  readonly scope: Scope;
}

/** A route reply is the answer of a handler as data. A text and bytes go as they are, and each other body goes as JSON. */
export interface HttpRouteReply {
  /** The status of the answer. The default is 200. */
  readonly status?: number | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: unknown;
}

/** The slots of a route: its server, and each other dependency by the name that the node gives it. */
export interface HttpRouteSlots extends Readonly<Record<string, SlotSpec>> {
  readonly host: Slot<HttpHost, { readonly kind: "http-host" }>;
  readonly "*": Slot<unknown, SlotSpec>;
}

const bytesOf = (body: unknown): { readonly bytes: Uint8Array; readonly type: string | null } => {
  if (body === undefined) return { bytes: new Uint8Array(), type: null };
  if (body instanceof Uint8Array) return { bytes: body, type: "application/octet-stream" };
  if (typeof body === "string") return { bytes: Buffer.from(body), type: "text/plain; charset=utf-8" };
  return { bytes: Buffer.from(JSON.stringify(body) ?? "null"), type: "application/json" };
};

/** This function writes the reply of a handler. A handler that wrote its answer gives no reply. */
const writeReply = (res: ServerResponse, reply: HttpRouteReply | undefined): void => {
  if (reply === undefined) {
    if (!res.headersSent && !res.writableEnded) res.writeHead(204).end();
    return;
  }
  const { bytes, type } = bytesOf(reply.body);
  res.writeHead(reply.status ?? (reply.body === undefined ? 204 : 200), {
    ...(type === null ? {} : { "content-type": type }),
    "content-length": String(bytes.byteLength),
    ...reply.headers,
  });
  res.end(bytes);
};

const methodsOf = (config: HttpRouteConfig): string[] => (typeof config.method === "string" ? [config.method] : [...config.method]);

/** The value of an `http-route` node: the count of its requests in flight. */
export interface HttpRoute {
  readonly inFlight: number;
}

/** The work of one route: its count, and the function that closes it in the table of its server. */
class RouteWork implements HttpRoute {
  inFlight = 0;
  off: () => void = () => {};
  private readonly waiters = new Set<() => void>();
  async track(work: () => Promise<void>): Promise<void> {
    this.inFlight += 1;
    try {
      await work();
    } finally {
      this.inFlight -= 1;
      if (this.inFlight === 0) for (const wake of this.waiters) wake();
    }
  }
  idle(): Promise<void> {
    if (this.inFlight === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = (): void => {
        this.waiters.delete(wake);
        resolve();
      };
      this.waiters.add(wake);
    });
  }
}

/**
 * This function makes the type `http-route`. A node of the type starts its handler for each request of its path. While the
 * node is not ready, the route answers 503 with `Retry-After`, and the handler does not start. The other routes of the server go on.
 */
export const httpRouteType = (): NodeType<HttpRouteConfig, HttpRoute, HttpRouteSlots, HttpRouteEvent> =>
  defineType<HttpRouteConfig, HttpRoute, HttpRouteSlots, HttpRouteEvent>({
    type: "http-route",
    role: "source",
    description: "One route of an HTTP server. Its handler gets the dependencies of the node.",
    slots: {
      host: slot<HttpHost>()({ kind: "http-host", description: "The server of the route." }),
      "*": slot<unknown>()({ description: "Each dependency of the handler." }),
    },
    handler: true,
    config: {
      type: "object",
      properties: {
        method: { anyOf: [{ type: "string", pattern: "^[A-Z]+$" }, { type: "array", items: { type: "string", pattern: "^[A-Z]+$" }, minItems: 1 }] },
        path: { type: "string", pattern: "^/" },
      },
      required: ["method", "path"],
      additionalProperties: false,
    },
    problems: ({ path }, id) => patternProblems(id, path),
    create: () => new RouteWork(),
    start({ id, config, deps, value, handle, admit, scope }) {
      const work = value as RouteWork;
      work.off = deps.host.route(id, {
        methods: methodsOf(config),
        path: config.path,
        answer: (request, response, params, context) =>
          work.track(async () => {
            if (!admit().ok) return plain(response, 503, "Service Unavailable");
            const url = new URL(pathOf(request.url) + ((request.url ?? "").match(/\?[^#]*/)?.[0] ?? ""), "http://host");
            // the abort of the node reaches each request: a drain of one route does not wait for the whole server
            const cut = (): void => context.abort(scope.signal.reason);
            scope.signal.addEventListener("abort", cut, { once: true });
            try {
              writeReply(response, (await handle({ request, response, params, url, scope: context })) as HttpRouteReply | undefined);
            } finally {
              scope.signal.removeEventListener("abort", cut);
            }
          }),
      });
    },
    close: ({ value }) => (value as RouteWork).off(),
    async drain({ value, signal, scope }) {
      const cut = (): void => scope.abort(signal.reason);
      if (signal.aborted) cut();
      else signal.addEventListener("abort", cut, { once: true });
      try {
        await (value as RouteWork).idle();
      } finally {
        signal.removeEventListener("abort", cut);
      }
    },
    stop: ({ value }) => (value as RouteWork).off(),
  });
