// The setup of the browser gate. A law reads the count of its runs from `process.env`, and a page has no `process`.
// This file gives an empty one, thus each law takes its default count.
//
// It gives no other global of Node. The gate must fail for code that needs one.
if (!("process" in globalThis)) Object.defineProperty(globalThis, "process", { configurable: true, value: { env: {} } });
