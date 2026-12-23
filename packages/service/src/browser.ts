// @mark1russell7/service/browser: the ports of a service in a page. It gives the HTTP client over `fetch`, the
// WebSocket client over the WebSocket of the browser, and the process port of a page. The clients are
// the clients of the entries `./http-client` and `./websocket`, thus their outcomes, their second try and their
// backoff are the same. A page closes with no more time: its stop aborts the work in the same task. The entry
// imports no `node:` module.

export type { Attempt, CheckOptions, ClientJoin, SendOptions, Sent } from "./client/core.ts";
export type { Detector, Manifestation, Meeting, Situation } from "./client/meets.ts";
export type { CheckRequest, HttpCall, HttpClient } from "./http-client/client.ts";
export type { AgentFactory, HttpAgent, HttpResponse } from "./http-client/connection.ts";
export type { WsMessageListener, WsReplies, WsReply, WsRequest, WsResponse } from "./websocket/client.ts";
export type { WsConnection, WsFactory, WsListeners } from "./websocket/connection.ts";
export type { BodyReader, FetchAgentOptions, FetchInit, FetchLike, FetchedResponse } from "./browser/fetch-agent.ts";
export { fetchAgent } from "./browser/fetch-agent.ts";
export type { BrowserHttpKnobs, BrowserHttpOptions, BrowserHttpSpec } from "./browser/http.ts";
export { browserHttpClient, browserHttpMeetings, browserHttpProblems } from "./browser/http.ts";
export type { BeaconOptions, PageEvents, PageLifecycleSource, PageProcessOptions, PageRuns, SendBeacon } from "./browser/page.ts";
export { BEACON_LIMIT, beacon, pageProcess, pageRuns } from "./browser/page.ts";
export type { BrowserWsClient, BrowserWsKnobs, BrowserWsOptions, BrowserWsSpec, PageSocket, PageSocketConstructor } from "./browser/ws.ts";
export { browserWs, browserWsClient, browserWsMeetings, browserWsProblems } from "./browser/ws.ts";
