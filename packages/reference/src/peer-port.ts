// The port of a peer that a test starts on port 0. Only the tests import this file, thus the image does not have it.
import type { Peer } from "@procedures/peer";

/** This function gives the port that a started peer got from the system for a transport. */
export const portOf = (peer: Peer, type: "http" | "websocket"): string => {
  const endpoint = peer.getEndpoints().find((each) => each.type === type);
  if (endpoint === undefined) throw new Error(`the peer has no endpoint of ${type}`);
  return new URL(endpoint.address).port;
};
