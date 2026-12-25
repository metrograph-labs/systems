// An example of the query: this file takes a global that only Node has.
export const bytes = (text: string): Uint8Array => Buffer.from(text);
