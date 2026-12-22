/** This function gives the code of an error: its `code`, or the status of an HTTP answer. */
export const codeOf = (error: unknown): string | null => {
  if (typeof error !== "object" || error === null) return null;
  const { code, status } = error as { readonly code?: unknown; readonly status?: unknown };
  if (typeof code === "string" && code !== "") return code;
  return typeof status === "number" ? `http ${status}` : null;
};
