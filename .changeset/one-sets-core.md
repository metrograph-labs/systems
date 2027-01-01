---
"@mark1russell7/algebra": patch
---

`sendChance` and `neverDownChances` of the entry `/availability` call `setsReliability` of `@mark1russell7/rigor-statistics` in place of their own recursion. The public API does not change. The last digit of a chance can differ: the largest gap over 14,950 random queries is 4.4e-16.

PATCH: no change of the public API.
