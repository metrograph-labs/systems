---
"@mark1russell7/harness": patch
---

A new fault `pulses` stops processes at planned times of a run on a schedule, and continues them. `Cell.pulses` is the plan, and `Run.pulses` has the instants of each stop. `pulsesProblems` checks a plan, and `pulsesVoid` tells why a late signal makes a run void.
