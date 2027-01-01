# @mark1russell7/algebra

## 0.9.29

### Patch Changes

- d54a451: The entry `/time` of quantity now has `valueIn`, `convert` and `factorOf` over its own table, and a test holds the size of its bundle. The two entries have the new function `limitIn`, which gives the number of an extent and `Infinity` for no limit. New scales: `DURATION_NS` from nanoseconds, `BITS_1000` for bits and `BITS_PER_SECOND_1000` for the rate of a link. `formatOnScale` and `formatOnScaleToParts` show an amount with no limit as `∞ s`. The service and the algebra use these functions and have no copy of them. PATCH: new exports, and each old call gives its old result.
- Updated dependencies [d54a451]
- Updated dependencies [9251d33]
  - @mark1russell7/quantity@0.9.0

## 0.9.28

### Patch Changes

- 2680202: `sendChance` and `neverDownChances` of the entry `/availability` call `setsReliability` of `@mark1russell7/rigor-statistics` in place of their own recursion. The public API does not change. The last digit of a chance can differ. A query with `atLeast` 2 or more, causes shared in part and many copies takes longer than before.
  
  PATCH: no change of the public API.
- Updated dependencies [d9feea0]
  - @mark1russell7/quantity@0.8.1

## 0.9.27

### Patch Changes

- bcaef7e: The list `TYPES` of the entry `/structure` has the types of `@mark1russell7/structures/catalog`. Before, TypeScript refused it as the argument of `checkPackage`: the result of `encode` had the type `unknown`, and not a type of JSON. Each `encode` now has the type of its JSON, for example a text. The values do not change.
  
  `INSTANT_RFC3339.encode` of `@mark1russell7/algebra` gives a `RangeError` for an instant out of the years 1 to 9999. Before, it gave `undefined`, which is not JSON.
  
  The package `@mark1russell7/quantity` has breaking changes, in one type only. A codec of your own with the type `AmountJson` must give `{ value, unit }` with two texts from `encode`.
  
  The law tests of the two packages now use `checkPackage` and `checkClaims` of `@mark1russell7/structures`. The local copy of the laws is not there now.
- Updated dependencies [bcaef7e]
  - @mark1russell7/quantity@0.8.0

## 0.9.26

### Patch Changes

- Updated dependencies [74e05e8]
  - @mark1russell7/quantity@0.7.0

## 0.9.25

### Patch Changes

- c5245a3: The new entry `@mark1russell7/algebra/structure` gives the types of the time as data with their laws. The durations are a group with a total order, and a duration acts on an instant. A calendar day and an instant are two types, and the map between them needs a time zone. A set of intervals has a union and an intersection. The root entry and the entry `/clock` do not import the new entry.
  
  PATCH: a new feature before 1.0.0.
- Updated dependencies [c5245a3]
  - @mark1russell7/quantity@0.6.3

## 0.9.24

### Patch Changes

- f4eea70: The entry `/cron` has three new functions. `lastFire` gives the last fire time at or before an instant. `firstFire` gives the first fire time of a list of schedules. `dueFire` gives the one start that replaces all missed fire times, with their count.

## 0.9.23

### Patch Changes

- 481f794: A `pow` in a `pow` in the arithmetic of a machine document has a limit for the size of its result, 2^23 bits. A larger result is unknown, and the
  reason names it. Before, a text of 34 characters stopped the process for seconds and then threw a `RangeError`. The limit does not change one
  `pow` of a double.
- f173326: `dayText` of the entry `./clock` has the option `seconds`. With `clock: true` it adds the seconds to the time: `Dec 3, 2:05:09 PM`. The option is
  also for the languages with a `locale`. The default text does not change. The level is PATCH: before 1.0.0, a new option raises PATCH.
- Updated dependencies [481f794]
- Updated dependencies [c5150bc]
  - @mark1russell7/quantity@0.6.1

## 0.9.22

### Patch Changes

- 48cdcf0: The fields of `RouteInterval`, `FlowTableSchedule`, `NetfilterWalk` and `NetfilterPath` have a text each. `storedChanges` gives the new record `NetfilterStoredChanges`: it has the same fields as before, and each field has a text. A tool that is made from the types of the package shows these texts to its user. The behaviour does not change.

## 0.9.21

### Patch Changes

- 5382d53: A topology is a graph: `networkOfTopology`, its law and its lab in the harness, and the terms of route convergence in the algebra.

## 0.9.20

### Patch Changes

- bce9c87: New functions give the paths that a card or a hypervisor gives to a guest. `flowTableSchedule` gives the path of each packet with a table of flows on the card. `failoverSpans` gives the path of the traffic while a virtual function goes away and comes back.
- bce9c87: New laws of the path between a program and a network card. `pcieRate` and `pcieTime` give the time of a DMA transfer. `hostSend` and `hostReceive` give the steps of one frame, with its copies and its moves between two NUMA nodes. `receiveSchedule` gives the interrupts of a train of frames, and the drops at a full ring.
- bce9c87: New functions walk one packet through the rules of a Linux host. `walkHook` gives each rule of a hook with its verdict. `netfilterPath` gives the hooks, the changes of NAT and the end of the packet. `storedChanges` gives the changes that conntrack keeps for later packets. `chooseRoute` gives the route of a destination.
- bce9c87: New laws of the wire of Ethernet. `LINE_CODES` has the line codes from 10BASE-T to 100GBASE-R4, and `frameSymbols` gives the symbols of a frame on each lane. `propagationTime` gives the time of a signal on a cable, and `frameErrorChance` gives the chance of a wrong checksum. `negotiateLink` gives the speed and the duplex of two ends, with the duplex mismatch.

## 0.9.19

### Patch Changes

- e28ef1d: The new entry `/cron` has a parser of cron expressions and the fire times of a schedule.
- 1945091: `dayText` of the entry `/clock` gives the text in another language with the option `locale`. The default stays en-US.
- e28ef1d: `dayText` of the entry `/clock` gives only the time of day with the option `date: false`.
- e28ef1d: The law of the transmit ring of a network card joins the laws of the egress path.
- 5852519: The entry `/clock` has `wallText` and `wallInstant`: the text `2026-12-03 10:04:05` of an instant on the clock of a zone, and its inverse. PATCH: new exports, before 1.0.0.
- 250ce04: Each field of a result has a doc comment. A tool that reads the types can show this text. The values and the types do not
  change.
- Updated dependencies [250ce04]
- Updated dependencies [250ce04]
  - @mark1russell7/quantity@0.6.0
