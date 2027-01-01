---
"@mark1russell7/quantity": patch
"@mark1russell7/service": patch
"@mark1russell7/algebra": patch
---

The entry `/time` of quantity now has `valueIn`, `convert` and `factorOf` over its own table, and a test holds the size of its bundle. The two entries have the new function `limitIn`, which gives the number of an extent and `Infinity` for no limit. New scales: `DURATION_NS` from nanoseconds, `BITS_1000` for bits and `BITS_PER_SECOND_1000` for the rate of a link. `formatOnScale` and `formatOnScaleToParts` show an amount with no limit as `∞ s`. The service and the algebra use these functions and have no copy of them. PATCH: new exports, and each old call gives its old result.
