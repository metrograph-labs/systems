---
"@mark1russell7/service": patch
---

The new entry `/throttle` has `throttle(run, { gapMs, lanes, clock, onOutcome })`, a trailing throttle on a clock. It starts the function one time in each gap at most, and the newest value of each lane gets its turn. The entry imports only the clock, so a page can use it.
