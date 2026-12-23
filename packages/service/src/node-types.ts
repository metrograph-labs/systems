// @mark1russell7/service/node-types: the types of the nodes that the package has, for the entry `/graph-runner`. Each client
// of the package is a type, and the HTTP server, its routes, the schedule and the consumer are types too. A client loads its driver only when it connects.
// This entry loads `node:http`, thus a page takes only the entry `/graph-runner`.

import type { NodeType } from "./graph-runner/types.ts";
import { grpcClientType, httpClientType, mongoClientType, pgClientType, rabbitClientType, redisClientType, wsClientType } from "./node-types/clients.ts";
import { rabbitConsumerType } from "./node-types/consumer.ts";
import { graphHealthType } from "./node-types/health.ts";
import { httpRouteType, httpServerType } from "./node-types/http.ts";
import { scheduleType } from "./node-types/schedule.ts";

export type { ClientChecks, ClientConfig, ClientNodeType, ClientTypeOptions, SecretText } from "./node-types/clients.ts";
export { grpcClientType, httpClientType, mongoClientType, pgClientType, rabbitClientType, redisClientType, wsClientType } from "./node-types/clients.ts";
export type { RabbitConsumerConfig, RabbitConsumerHandle, RabbitConsumerSlots, RabbitMessageEvent } from "./node-types/consumer.ts";
export { rabbitConsumerType } from "./node-types/consumer.ts";
export type { GraphHealthConfig, GraphHealthSlots, NodeProbe } from "./node-types/health.ts";
export { graphHealthType } from "./node-types/health.ts";
export type {
  HostedRoute,
  HttpHost,
  HttpRoute,
  HttpRouteConfig,
  HttpRouteEvent,
  HttpRouteReply,
  HttpRouteSlots,
  HttpServerConfig,
  HttpServerTypeOptions,
} from "./node-types/http.ts";
export { httpRouteType, httpServerType } from "./node-types/http.ts";
export type {
  AuthorityLease,
  AuthorityLeaseOptions,
  NodeLease,
  ScheduleConfig,
  ScheduleEvent,
  ScheduleHandle,
  ScheduleSlots,
  ScheduleTypeOptions,
} from "./node-types/schedule.ts";
export { authorityLeaseType, scheduleType } from "./node-types/schedule.ts";

/**
 * This function gives each type of the package with its default options, for `typeRegistry`. A program that changes the options of
 * a type, for example the `replies` of a WebSocket client, makes that type itself.
 */
export const builtInTypes = (): readonly NodeType[] =>
  [
    redisClientType(),
    pgClientType(),
    mongoClientType(),
    rabbitClientType(),
    httpClientType(),
    wsClientType(),
    grpcClientType(),
    httpServerType(),
    httpRouteType(),
    graphHealthType(),
    scheduleType(),
    rabbitConsumerType(),
  ];
