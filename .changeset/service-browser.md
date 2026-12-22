---
"@mark1russell7/service": patch
---

The new entry `./browser` gives the ports of a service in a page. They are an HTTP client over `fetch`, a WebSocket client over the WebSocket of the browser, and the process port of a page. `ProcessPort` has the optional field `immediate`, for a process that gets no time after its trigger. The entries of the clients load `node:net` only at a dial.
