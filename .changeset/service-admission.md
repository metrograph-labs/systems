---
"@mark1russell7/service": patch
---

The new entry `/admission` gives each request a lease of its cost before the request operates.

- `openAdmission` holds the size of a service, for example memory, event-loop time and connections. A request that does not fit waits in a queue with a bound, or gets a refusal with its reason and its resource.
- `runAdmitted` takes the lease, starts the work and gives the lease back. `wholeCost` rounds a cost up to whole amounts.
- The entry `/otel` has `admissionMetrics` and `tracedAdmission`: the answers, the waits, the length of the queue, the used amounts and a span for each request for a lease.
