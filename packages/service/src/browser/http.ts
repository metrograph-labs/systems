import type { Quantity } from "@mark1russell7/quantity";
import { timeProblems, wrapperTimerProblems } from "../client/core.ts";
import type { Detector, Meeting } from "../client/meets.ts";
import { WHAT, immediate } from "../client/meets.ts";
import type { CheckRequest, HttpClient, HttpClientKnobs, HttpClientOptions, HttpPlatform } from "../http-client/client.ts";
import { httpClientOn } from "../http-client/client.ts";
import type { AgentFactory } from "../http-client/connection.ts";
import type { Operation } from "../operation.ts";
import { fetchAgent } from "./fetch-agent.ts";
import { HELD, addressProblems, heldKnobs, hostOf, portOf } from "./problems.ts";

/** These are the knobs of an HTTP client that a page obeys. The browser holds each other knob of the client of Node. */
export interface BrowserHttpKnobs {
  /** This time bounds each call: from its start until the end of the body of its response. */
  readonly request_timeout: Quantity;
  /** This time bounds the close of the client: the wait for the calls in flight, then the abort of each one. */
  readonly close_bound: Quantity;
}

/** This spec is the declaration of one HTTP client in a page. */
export interface BrowserHttpSpec {
  /** This text is the origin of the server, for example `https://api.example.com`. */
  readonly origin: string;
  /** This identifier is the component in the corpus, or null. */
  readonly system: string | null;
  readonly knobs: BrowserHttpKnobs;
  /** This request is the request of the round-trip check, and of the first request at the connect. `fetch` cannot send `OPTIONS *`, thus the spec gives it. */
  readonly check: CheckRequest;
  /** These operations add to the table of the client, or change it. */
  readonly operations?: Readonly<Record<string, Operation>> | undefined;
}

/** These options make a client in a page. Without `create`, the client uses `fetchAgent` on the origin of its spec. */
export interface BrowserHttpOptions extends Pick<HttpClientOptions<Uint8Array>, "clock" | "record" | "callContext"> {
  readonly create?: AgentFactory<Uint8Array> | undefined;
}

/** This function gives the problems of a spec for a page. */
export const browserHttpProblems = (name: string, spec: BrowserHttpSpec): string[] => [
  ...addressProblems(name, "origin", spec.origin, ["http:", "https:"]),
  ...heldKnobs(name, spec.knobs, ["request_timeout", "close_bound"]),
  ...timeProblems(name, { close_bound: spec.knobs.close_bound }),
  ...wrapperTimerProblems(name, spec.knobs, { request_timeout: "a call" }),
  ...(spec.check.path.startsWith("/") ? [] : [`${name}'s check has the path ${spec.check.path}: fetch sends only a path that starts with "/"`]),
];

/** This function gives the manifestations that a client over `fetch` can meet. A page does not see an idle connection, thus each detector is for a call in flight. */
export const browserHttpMeetings = (name: string, knobs: Pick<HttpClientKnobs, "request_timeout">): Meeting[] => {
  const call: Detector = {
    by: "request_timeout",
    within: knobs.request_timeout,
    situation: "in flight",
    effect: `the timer of the wrapper ends the call as indeterminate, and ${name} aborts its fetch`,
  };
  const failed = immediate("in flight", "fetch fails, and the call is indeterminate, because a page does not see the connection");
  return [
    { manifestation: "rst", what: WHAT.rst, detectors: [failed] },
    { manifestation: "fin", what: WHAT.fin, detectors: [failed] },
    { manifestation: "blackhole", what: WHAT.blackhole, detectors: [call] },
    { manifestation: "freeze-host", what: WHAT["freeze-host"], detectors: [call] },
    { manifestation: "freeze-process", what: WHAT["freeze-process"], detectors: [call] },
    { manifestation: "app-stall", what: "the server holds its reply, for example in a slow handler, and its kernel stays up", detectors: [call] },
  ];
};

const PLATFORM: HttpPlatform = {
  knobs: ({ request_timeout, close_bound }) => ({ request_timeout, close_bound }),
  meets: browserHttpMeetings,
  steps: ["local-state", "round-trip"],
};

/**
 * This function makes an HTTP client in a page, a dependency of a service over `fetch`. Its outcomes, its second try, its
 * trace headers and its deadline are those of `httpClient`. The close of the page aborts each request in the same task.
 */
export const browserHttpClient = (name: string, spec: BrowserHttpSpec, options: BrowserHttpOptions = {}): HttpClient<Uint8Array> => {
  const problems = browserHttpProblems(name, spec);
  if (problems.length > 0) throw new Error(problems.join("; "));
  const url = new URL(spec.origin);
  const knobs: HttpClientKnobs = {
    connect_bound: spec.knobs.request_timeout,
    request_timeout: spec.knobs.request_timeout,
    pool_idle_expiry: HELD,
    hint_buffer: { value: 0, unit: "s" },
    server_idle_close: HELD,
    keepalive_idle: HELD,
    max_connection_age: HELD,
    close_bound: spec.knobs.close_bound,
    retrans_giveup_time: HELD,
  };
  return httpClientOn<Uint8Array>(
    name,
    { host: hostOf(url), port: portOf(url), system: spec.system, knobs, pool: { max: 1 }, check: spec.check, operations: spec.operations },
    { ...options, create: options.create ?? fetchAgent({ origin: spec.origin }) },
    PLATFORM,
  );
};
