---
"@mark1russell7/harness": patch
---

A gRPC probe has the option `replyBytes`. The call in flight then asks the gRPC server of the harness for a reply with so many bytes more, for example behind an MTU black hole. The server answers a check of the service `long:<bytes>` with them, in a field that each client skips.
