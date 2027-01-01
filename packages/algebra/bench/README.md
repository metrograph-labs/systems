# The speed gate of the algebra package

`speed-gate.ts` times the code of a pull request against its base commit. Each case takes at most 1.5 times the time of the base. Each run also times a base that is 2 times slower, and the gate must see it. When it does not see it, the run is a no read, and a no read is not a pass.

## The timers of the platform are a record only

The case `start and cancel 5000 timers of the platform` was in the gate. In 7 of 21 runs of CI from 2026-12-29 to 2026-12-31, its first read gave no outcome. In 5 of these runs, the second read gave no outcome too. The table shows 10 of the 21 runs: each run with a no read, and the 3 newest runs with one read.

| Run | Processor | Spread of the base | Slower base (interval) | Reads | Result |
| --- | --- | --- | --- | --- | --- |
| 52631680852 | AMD EPYC 9V74 | 0.12 | 1.79 (1.29 to 2.37) | 2 | no read |
| 52640392754 | Intel Xeon | 0.10 | 1.80 (1.25 to 2.36) | 2 | no read |
| 52663080560 | Intel Xeon | 0.10 | 1.84 (1.45 to 2.63) | 2 | no read |
| 52783734804 | AMD EPYC 9V45 | 0.13 | 1.93 (1.41 to 2.49) | 2 | no read |
| 53058242082 | AMD EPYC 9V74 | 0.11 | 1.74 (1.46 to 2.08) | 2 | no read |
| 52759402381 | AMD EPYC 9V74 | 0.10 | 1.80 (1.65 to 1.99) | 2 | pass |
| 52872878135 | AMD EPYC 9V74 | 0.10 | 1.76 (1.51 to 1.98) | 2 | pass |
| 52857804923 | AMD EPYC 9V74 | 0.10 | 1.79 (1.57 to 2.03) | 1 | pass |
| 52861713064 | AMD EPYC 7763 | 0.01 | 1.81 (1.74 to 1.88) | 1 | pass |
| 52919639836 | AMD EPYC 7763 | 0.04 | 1.88 (1.78 to 2.22) | 1 | pass |

The spread is the standard deviation of the first 16 base times over their mean. The interval is from the last read.

The reason is the work of the platform:

- A CPU profile of the case gives 85 % of the time to the timers of Node.js, 6 % to `clock.ts` and 6 % to the garbage collector.
- Each timer allocates approximately 920 bytes, and 570 bytes on a platform that does no work. All 5000 timers are live at one time.
- The size of the case is not the reason. The time of a sample is the same as in the other cases, and they have a small spread.

Thus the case did not examine this package. With a planted loss in each start and each cancel of `clock.ts`, it read 1.23 times the base, from 0.97 to 1.60. The gate does not see that loss.

The gate has the case `start 20000 timers on a still platform, and cancel or fire each`. The platform of this case only counts, thus the time is the time of `clock.ts`. The same planted loss reads 2.70 times the base, from 2.29 to 3.06, and the gate blocks it. These two reads and the profile are from one computer with other work, not from CI. Thus they show the direction, and they are not a proof.

The first CI run of the new case is 53062326356, on an AMD EPYC 9V74. The case had an outcome in the first read:

- The head reads 0.998 times the base, from 0.972 to 1.021. The code of the package is the same on the two sides.
- The slower base reads 2.013 times the base, from 1.963 to 2.051. In the table, the best interval of the old case starts at 1.78.
- The spread of the base is 0.10, because of one sample of 1.93 ms. The other 15 samples are from 1.37 to 1.47 ms. One such sample does not move the interval.

This is one run on one processor. A no read of this case in a later run is a reason to examine the case again.

The case of the platform stays as a record. After the gate, `speed-gate.ts` prints its times as a line with the name `record-pair`. The record has no limit, and it does not change the result of the gate. The limit of 1.5 and the slower base of 2 did not change.
