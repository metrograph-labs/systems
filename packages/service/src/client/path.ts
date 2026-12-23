// The path of a client to its host (SYS-139 part 2): the address that the next connection dials. Before the first change,
// the client gives the platform no lookup, thus the platform dials as it does today. After a change, the client dials the
// next address of the DNS answer first. The module loads node:dns only at that time.

import type { Action, Recovery } from "../diagnosis.ts";

/** A path address is one address of the DNS answer of a host. */
export interface PathAddress {
  readonly address: string;
  readonly family: number;
}

/** This function gives the addresses of a host, in the order of the DNS answer. */
export type Resolve = (host: string) => Promise<readonly PathAddress[]>;

/** This type is the option `lookup` of `net.connect` in Node. With `all`, the callback gets a list. */
export type PathLookup = (
  host: string,
  options: { readonly all?: boolean | undefined },
  callback: (error: Error | null, address?: string | readonly PathAddress[], family?: number) => void,
) => void;

/** A dial path is the path of the new connections after a change. Its id changes at each change of the path. */
export interface DialPath {
  readonly id: number;
  readonly lookup: PathLookup;
}

/** An address path is the path of one client: its side of the action `change-path`, and what its next connection dials. */
export interface AddressPath {
  /** This recovery takes `change-path`, with the labels `ipv4` and `ipv6`. A host that is an address has no other path. */
  readonly transport: Recovery;
  /** This function gives the path of the next connection. It is undefined before the first change. */
  current(): DialPath | undefined;
  /** This method tells the remote address of a connection that opened. The next change moves away from it. */
  used(address: string | null): void;
}

const FAMILIES: ReadonlyMap<string, number> = new Map([
  ["ipv4", 4],
  ["ipv6", 6],
]);

/** A turn tells how a change leaves the old address of a path. */
export interface PathTurn {
  /** The turn starts after this address of the answer. Without it, the turn starts at the first address. */
  readonly after?: string | null | undefined;
  /** This address is in use at this time. The turn gives it only when the answer has no other address. */
  readonly avoid?: string | null | undefined;
  /** This label, `ipv4` or `ipv6`, keeps the turn on the addresses of that family, if the answer has one. */
  readonly prefer?: string | undefined;
}

/** This function gives the next address of a DNS answer, in a circle. It is undefined when the answer is empty. */
export const nextAddress = (answer: readonly PathAddress[], { after, avoid, prefer }: PathTurn = {}): PathAddress | undefined => {
  const family = prefer === undefined ? undefined : FAMILIES.get(prefer);
  const own = answer.filter((one) => one.family === family);
  const list = own.length > 0 ? own : answer;
  const start = list.findIndex((one) => one.address === after) + 1;
  const turned = [...list.slice(start), ...list.slice(0, start)];
  return turned.find((one) => one.address !== avoid) ?? turned[0];
};

/** This function gives the addresses of a host from the resolver of the platform, as `net.connect` does. */
export const nodeResolve: Resolve = async (host) => {
  const specifier = "node:dns/promises";
  const dns = (await import(specifier)) as { lookup(host: string, options: { readonly all: true }): Promise<PathAddress[]> };
  return dns.lookup(host, { all: true });
};

/** This function tells if a host is an address: then it has no DNS answer, and no other path. */
const isAddress = (host: string): boolean => host.includes(":") || /^\d+(\.\d+){3}$/.test(host);

/** This transport takes no action: the host has one path, or the platform of the client holds the path. */
export const NO_PATH: Recovery = { actions: [], take: () => false };

/**
 * This function makes the path of a client to its host.
 *
 * - A change takes effect at the next new connection. An open connection stays.
 * - The path keeps its address until the next change, or until the address leaves the DNS answer.
 * - The other addresses follow the chosen one. Thus Node can still connect when the chosen address does not answer.
 */
export const addressPath = (host: string, resolve: Resolve = nodeResolve): AddressPath => {
  let id = 0;
  // the address of the last connection. It is not the chosen one when that address did not answer
  let last: string | null = null;
  let chosen: string | null = null;
  let prefer: string | undefined;
  let changing = false;

  const order = async (): Promise<readonly PathAddress[]> => {
    const answer = await resolve(host);
    const kept = changing ? undefined : answer.find((one) => one.address === chosen);
    // with no connection before the change, the platform dialed the first address of the answer
    const from = last ?? answer[0]?.address;
    // the turn goes on from the last choice: an address that did not answer gets no second try before the others
    const first = kept ?? nextAddress(answer, changing ? { after: chosen ?? from, avoid: from, prefer } : { prefer });
    if (first === undefined) throw new Error(`the DNS answer of ${host} has no address`);
    changing = false;
    chosen = last = first.address;
    return [first, ...answer.filter((one) => one !== first)];
  };

  const lookup: PathLookup = (_, options, callback) => {
    order().then(
      (list) => (options.all === true ? callback(null, list) : callback(null, list[0]!.address, list[0]!.family)),
      (error: unknown) => callback(error instanceof Error ? error : new Error(String(error))),
    );
  };

  return {
    transport: isAddress(host)
      ? NO_PATH
      : {
          actions: ["change-path"],
          labels: [...FAMILIES.keys()],
          take: (action: Action) => {
            if (action.kind !== "change-path") return false;
            prefer = action.prefer;
            changing = true;
            id += 1;
            return true;
          },
        },
    current: () => (id === 0 ? undefined : { id, lookup }),
    used: (address) => {
      // Node writes an IPv4 address on an IPv6 socket with this prefix
      if (address !== null) last = address.replace(/^::ffff:/i, "");
    },
  };
};
