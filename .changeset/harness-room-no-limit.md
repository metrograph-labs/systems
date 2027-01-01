---
"@mark1russell7/harness": patch
---

`roomNeeded` takes a disk with no limit as `unbounded("B")`, because `@mark1russell7/quantity` refuses an infinite number. A disk with a size works as before.

PATCH: the parameter accepts more than before, and each call of today is correct.
