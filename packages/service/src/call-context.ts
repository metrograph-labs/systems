// The context of a call across the network: the trace and the baggage in the headers of the call, and the
// active scope. This file has types only. The entry @mark1russell7/service/otel gives `callContext`, an
// implementation on the API of OpenTelemetry. The HTTP transport, the HTTP client and the gRPC client take one
// as an option, thus they do not load the API themselves.

import type { Scope } from "./scope.ts";

/** These are the headers of an incoming call, as `node:http` gives them: the names are in lower case. */
export type IncomingHeaders = Readonly<Record<string, string | readonly string[] | undefined>>;

/**
 * A call context reads the trace of an incoming call, keeps the active scope, and writes the trace of an
 * outgoing call. The HTTP transport makes one scope for each request, with the trace of `trace()`, and does
 * the handler in `run()`. The clients read `current()` for the trace and the remaining time of a call.
 */
export interface CallContext {
  /**
   * This function gives the trace of an incoming call from its headers, for the option `trace` of `entry()`.
   * The trace has the baggage only when `trusted` is true. A call that is not trusted joins the trace of its
   * caller, but its baggage is dropped.
   */
  trace(headers: IncomingHeaders, trusted: boolean): unknown;
  /** This function makes a scope the active scope while `fn` operates. The active context gets the trace of the scope. */
  run<T>(scope: Scope, fn: () => T): T;
  /** This function gives the active scope, or `undefined` outside each `run()`. */
  current(): Scope | undefined;
  /**
   * This function gives the trace headers of an outgoing call, for example `traceparent`. They come from the
   * scope, or from the active context without a scope. The headers have no time: `timeoutHeaders` of the entry
   * `/scope` gives `timeout-ms`.
   */
  headers(scope?: Scope): Record<string, string>;
  /**
   * This optional function opens the span of an incoming HTTP request, with the trace of `trace()` as its parent.
   * The transport gives the trace of the result to the scope of the request. It ends the span when the response
   * closes. Without it, the transport makes no span.
   */
  serve?(trace: unknown, facts: ServerCallFacts): ServerSpan;
  /**
   * This optional function opens the span of an outgoing HTTP request in the active scope of its caller. The client
   * sends the headers of the result in place of `headers()`. It ends the span when the call settles, after each
   * try. Without it, the client makes no span.
   */
  call?(scope: Scope | undefined, facts: ClientCallFacts): ClientSpan;
  /**
   * This optional function opens the span of an outgoing gRPC call in the active scope of its caller. The client
   * sends the headers of the result in the metadata, in place of `headers()`. It ends the span when the call settles,
   * after each try. Without it, the client makes no span.
   */
  rpc?(scope: Scope | undefined, facts: ClientRpcFacts): ClientRpcSpan;
  /**
   * This optional function tells if an outgoing call takes the context of its caller to its host. The context is the
   * trace headers and the remaining time in `timeout-ms`. Without it, each call takes them.
   */
  sendsTo?(facts: ClientCallFacts): boolean;
  /**
   * This optional function does a unit of work that no request started, in a span of its own. A unit is the start of a
   * service, a round of a worker or a job of a consumer. The span starts a new trace, because the unit is not a part of its cause. The
   * cause is a trace of `trace()` or of another unit, and the span gets a link to it. `fn` gets the trace of the span, for
   * the scope of the unit. It tells the end of the unit with `end`. Without this function, a unit has no span.
   */
  work?<T>(cause: unknown, facts: WorkFacts, fn: (trace: unknown, end: (outcome: WorkOutcome) => void) => Promise<T>): Promise<T>;
}

/** These are the facts of a unit of work, for the name and the attributes of its span. */
export type WorkFacts =
  | { readonly kind: "start"; readonly name: string }
  | { readonly kind: "round"; readonly name: string; readonly lane: number; readonly round: number }
  | { readonly kind: "job"; readonly name: string; readonly delivery: number };

/** This is the end of a unit of work. A refusal and a failure set the status of the span to ERROR. A cut of the shutdown does not. */
export interface WorkOutcome {
  readonly kind: "done" | "failed" | "refused" | "cut";
  readonly error?: unknown;
}

/** These are the facts of an incoming HTTP request, for the name and the attributes of its span. */
export interface ServerCallFacts {
  readonly method: string;
  /** This text is the path of the request target, without its query. */
  readonly path: string;
  /** This text is the version of HTTP, for example `1.1` or `2.0`. */
  readonly protocol?: string | undefined;
}

/** These are the facts of an outgoing HTTP request, for the name and the attributes of its span. */
export interface ClientCallFacts {
  readonly method: string;
  /** This text is the request target. It can have a query. */
  readonly path: string;
  readonly host: string;
  readonly port: number;
}

/** These are the facts of an outgoing gRPC call. The HTTP method is `POST`, and the path is the full path of the gRPC method, for example `/kv.KV/Get`. */
export interface ClientRpcFacts extends ClientCallFacts {
  /** True tells that the operations of the client name this method. The conventions permit only such a name in `rpc.method`. */
  readonly declared: boolean;
}

/** A server span is the span of one incoming request. The transport ends it one time. */
export interface ServerSpan {
  /** This value is the trace of the scope of the request. It holds the span. */
  readonly trace: unknown;
  /**
   * This function ends the span with the status of the response, or with no status when no response went. The route is the
   * template of the path, for example `/orders/:id`, or undefined when no handler named one.
   */
  end(status: number | undefined, route?: string): void;
}

/** A client span is the span of one outgoing call, over each try. The client ends it one time. */
export interface ClientSpan {
  /** These are the trace headers of the call, for example `traceparent`. They are empty for a host that gets no trace. */
  readonly headers: Record<string, string>;
  /** This function ends the span with the outcome of the call. */
  end(outcome: ClientCallOutcome): void;
}

/** An RPC span is the span of one outgoing gRPC call, over each try. The client ends it one time. */
export interface ClientRpcSpan {
  /** These are the trace headers of the call, for its metadata. They are empty for a host that gets no trace. */
  readonly headers: Record<string, string>;
  /** This function ends the span with the outcome of the call. */
  end(outcome: ClientRpcOutcome): void;
}

/** This is the outcome of an outgoing gRPC call: the name of its status code, or the error of a call with no status. */
export interface ClientRpcOutcome {
  /** This text is the name of the status code of the last try, for example `OK` or `UNAVAILABLE`. */
  readonly code?: string | undefined;
  /** This text is the kind of the error of a call with no status, for example `indeterminate`. */
  readonly errorType?: string | undefined;
  /** This text tells about the error of a call that is not OK. */
  readonly error?: string | undefined;
}

/** This is the outcome of an outgoing call: the status of a response, or the error of a call with no response. */
export interface ClientCallOutcome {
  readonly status?: number | undefined;
  /** This text is the kind of the error of a call with no response, for example `indeterminate`. */
  readonly errorType?: string | undefined;
  /** This text tells about the error of a call with no response. */
  readonly error?: string | undefined;
  /** This count is the number of tries of the call. */
  readonly attempts: number;
}
