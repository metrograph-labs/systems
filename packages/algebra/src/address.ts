/**
 * These functions read IP addresses and choose a route. An address is a count of bits and one number, thus a prefix is a
 * shift. They are here for `./netfilter.ts` only until a package of network names and addresses exists.
 */

/** An IP address as an integer of 32 or 128 bits. */
interface Address {
  readonly bits: 32 | 128;
  readonly value: bigint;
}

const readV4 = (text: string): bigint | null => {
  const parts = text.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)) return null;
  return parts.reduce((sum, part) => sum * 256n + BigInt(part), 0n);
};

const readV6 = (text: string): bigint | null => {
  // an IPv4 address in the last 32 bits
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted !== null) {
    const low = readV4(dotted[2]!);
    return low === null ? null : readV6(`${dotted[1]}${(low >> 16n).toString(16)}:${(low & 0xffffn).toString(16)}`);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const [head, tail] = halves.map((half) => (half === "" ? [] : half.split(":")));
  const given = [...head!, ...(tail ?? [])];
  if (!given.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return null;
  if (tail === undefined ? given.length !== 8 : given.length > 7) return null;
  const groups = tail === undefined ? given : [...head!, ...Array.from({ length: 8 - given.length }, () => "0"), ...tail];
  return groups.reduce((sum, group) => sum * 65536n + BigInt(`0x${group}`), 0n);
};

/** This function reads the text of an address. A text that is not an address gives `null`. */
export const readAddress = (text: string): Address | null => {
  const v6 = text.includes(":");
  const value = v6 ? readV6(text) : readV4(text);
  return value === null ? null : { bits: v6 ? 128 : 32, value };
};

/** This function tells if an address is in a prefix. Two different families do not match. A wrong text throws a `RangeError`. */
export const inPrefix = (address: string, prefix: string, length: number): boolean => {
  const own = readAddress(address);
  const net = readAddress(prefix);
  if (net === null) throw new RangeError(`not an address: ${prefix}`);
  if (!Number.isInteger(length) || length < 0 || length > net.bits) throw new RangeError(`not a length of a prefix of ${net.bits} bits: ${length}`);
  if (own === null || own.bits !== net.bits) return false;
  const rest = BigInt(net.bits - length);
  return own.value >> rest === net.value >> rest;
};

/** A route of a table: a prefix, and what the kernel does with a packet to it. */
export interface Route {
  readonly prefix: string;
  readonly length: number;
  readonly device: string;
  /** the next hop. Without it, the destination is a neighbour on the device */
  readonly via?: string;
  /** the kernel takes the smaller metric between two routes with the same prefix. The default is 0 */
  readonly metric?: number;
}

/**
 * This function gives the route of a destination: the longest prefix that holds it, and then the smallest metric. No
 * route gives `null`, and a connect then fails with `ENETUNREACH`.
 */
export const chooseRoute = <R extends Route>(routes: readonly R[], destination: string): R | null =>
  routes
    .filter((route) => inPrefix(destination, route.prefix, route.length))
    .reduce<R | null>((best, route) => (best === null || route.length > best.length || (route.length === best.length && (route.metric ?? 0) < (best.metric ?? 0)) ? route : best), null);
