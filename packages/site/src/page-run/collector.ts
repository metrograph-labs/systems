/** The name of the search parameter that names the collector. */
export const COLLECTOR = "collector";

/** Where the signals go: to a collector, or nowhere, with the reason when the reader named a wrong one. */
export type Collector = { readonly endpoint: string; readonly problem: null } | { readonly endpoint: null; readonly problem: string | null };

const LOCAL: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * This function reads the collector from the address of the page. A link can hold an address of its author. Thus the
 * page takes only a collector on the computer of the reader or on the site itself.
 */
export const collectorOf = (href: string): Collector => {
  const page = new URL(href);
  const text = page.searchParams.get(COLLECTOR);
  if (text === null || text === "") return { endpoint: null, problem: null };
  const url = URL.canParse(text) ? new URL(text) : null;
  if (url === null || !/^https?:$/.test(url.protocol)) return { endpoint: null, problem: `"${text}" is not an address of http or https.` };
  if (!LOCAL.has(url.hostname) && url.origin !== page.origin) return { endpoint: null, problem: `${url.host} is not this computer. The page sends its signals only to this computer.` };
  return { endpoint: `${url.origin}${url.pathname.replace(/\/+$/, "")}`, problem: null };
};
