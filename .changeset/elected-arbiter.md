---
"@mark1russell7/service": minor
---

The arbiter of a lease has the new kind `elected`. The new entry `/elected` operates three or more voters that keep the log together. A majority picks the writer, and each answer waits until a majority has the event. `claimHolder` stops the jobs of an owner that cannot renew its claims. `electedMetrics` and `tracedElected` of the entry `/otel` give its telemetry.

The change is minor, because the types `Arbiter`, `AuthorityEvent`, `AuthorityRecord`, `EpochReason` and `Refusal` have new members. A program that reads each member of these types must read the new ones. An `Authority` also has the methods `claim` and `release`, and its state has `claims`.
