// The bytes of the clients. A browser has no `Buffer`, thus the clients make and read their bytes here. In Node, the
// functions give the same bytes as before: a `Buffer`, which is a `Uint8Array`.

/** This type is the part of the `Buffer` of Node that the function uses. A browser has none. */
interface NodeBuffer {
  from(text: string, encoding: "utf8"): Buffer;
}

/** This function gives the UTF-8 bytes of a text: a `Buffer` in Node, and a `Uint8Array` in a browser. */
export const utf8 = (text: string): Uint8Array => {
  const node = (globalThis as { Buffer?: NodeBuffer }).Buffer;
  return node === undefined ? new TextEncoder().encode(text) : node.from(text, "utf8");
};

/** This function gives the text of UTF-8 bytes. A byte that is not UTF-8 gives the replacement character. */
export const textOfUtf8 = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** This function joins parts of bytes into one array. */
export const joinBytes = (parts: readonly Uint8Array[]): Uint8Array => {
  const joined = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.byteLength;
  }
  return joined;
};
