---
"@mark1russell7/service": patch
---

`httpTransport` has the option `admission`. Each request takes a lease of its cost before a handler gets it, and a request with no lease gets a 503 with `Retry-After`. Its body gives the reason. The new type `HttpAdmission` is in the entry `/http`.
