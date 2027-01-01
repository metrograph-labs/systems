---
"@mark1russell7/harness": patch
---

The judge of a throttle cell reads a step that charged two batches. In the sleep of a task, another cgroup can empty the stock of the CPU, and then the next page charges one more batch. The new function `chargesOf` gives the count of the charges of a step from its events `high`. The judge compares that count with the time of the step, and with the rise of the usage in all such steps of a run. `stepBand` takes the count of the charges, and `MemoryStepReading` has the field `rise`. PATCH: a repair and a new feature before 1.0.0.
