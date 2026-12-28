import { isIP } from "node:net";

/** This function tells if a text is an address. */
export const isAddress = (text: string): boolean => isIP(text) !== 0;
