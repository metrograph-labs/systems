---
"@mark1russell7/quantity": patch
---

The table of units has the unit `ratio`, a plain ratio with no unit. Its kind is `ratio`, and it converts to `%`, `ppm` and `ppb`. `format` prints
only its number: `1.32`. The spelling `1` of UCUM names it. `ratio(a, b)` gives the ratio of two amounts in this unit, after an exact conversion:
2 h to 30 min is 4. The level is PATCH: before 1.0.0, a new unit and a new export raise PATCH.
