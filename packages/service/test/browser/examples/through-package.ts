// An example of the query: this package takes a module of Node at its load.
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";

export const manager = (): AsyncLocalStorageContextManager => new AsyncLocalStorageContextManager();
