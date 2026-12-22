// The role of a socket of the driver mongodb, by the stack of the call that makes it.

/** This function gives the role of a socket from the stack of its call: the round trip, the monitor, the pool or another caller. */
export const roleOf = (stack: string): "rtt" | "monitor" | "pool" | "other" => {
  if (/measureRoundTripTime/.test(stack)) return "rtt";
  if (/sdam[\\/]monitor\.js/.test(stack)) return "monitor";
  if (/cmap[\\/]connection_pool\.js/.test(stack)) return "pool";
  return "other";
};
