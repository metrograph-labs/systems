# @mark1russell7/quantity

## 0.9.0

### Minor Changes

- 9251d33: Each unit, each result and each text follows one rule, also for a rare input. This release has breaking changes.
  
  **Breaking, the units**
  
  - A unit with no dimension has the correct kind. `m/km` is a `ratio`, and `USD/EUR` and `sr` are `derived`. Before, each of them was a `count`, thus `quantitySchema("count")` accepted an exchange rate.
  - A plain number goes away in a product: `count` times `s` is `s`, and `s` divided by `s` is `ratio`. Before, the results were `count·s` and `count`.
  - An exponent of 0 is no unit: `m^0` is a `UnitError`. A unit text has 256 characters at most, and a name in braces has 64.
  - The field `percent` of an atom is now `share`, and the key of a share in `counts` is `of:1RM`. `{of 1RM}` does not convert to `%{1RM}`.
  - `GT{read}/s` keeps its transfers. Its kind is `transfer-rate`, and it does not convert to `{read}/s`.
  - `unitSystem` refuses a whole spelling that hides a unit or that names none. A parsed unit is frozen.
  - The product of two levels is a `UnitError`, also for `divideUnits("dB", "dB")`. A level has no multiple, thus `scale` refuses it.
  
  **Breaking, the results**
  
  - A result past the largest double is a `RangeError`, not `Infinity`. `scale` by a factor that is not finite is a `RangeError` too, not a `UnitError`.
  - `round` takes a half away from 0, as `format` does: -1.005 is -1.01. It keeps each digit of a price for one thing. Before, it gave 0 for 0.000003 `USD/{token}`.
  - `37 degC{body}` is `98.6 degF{body}`. Before, the name in braces removed the offset.
  - The mean of one level is that level, and the mean of high levels is not `Infinity`.
  
  **Breaking, the texts**
  
  - `formatOnScale` and `format` write one amount in one form: `$12/h`, `34%`, `120/min`. An amount with no limit is `$∞/mo`. A value that is not finite is a `RangeError`.
  - Money with a name prints as money: `$1,234.50 tax`. A counted thing has the correct plural: `12 queries`.
  - `formatDuration` shows a time below 1 s in `ms`, `us` or `ns`. Before, 0.001 s was `0 s`.
  - A compound shows a small amount in its last units, and 2 `yr` is `2 years`. Units in the wrong order and a count of 0 `parts` are a `RangeError`.
  - The reasons of `whyNotConvertible` and the messages of the schemas have new words. Read the field `code`, not the text.
  
  **Breaking, the schemas**
  
  - An empty list of kinds is a `RangeError`. Before, such a schema accepted each unit.
  - The operations of `/structure` refuse an amount of a different dimension. Its decoder refuses a value of more than 4096 characters and a dimension that is no unit.
  
  **New**
  
  - `parseQuantity` reads an amount from a text: `1.5 KiB`, `$1,234.56/mo`, `2 h 11 min 15 s`.
  - `formatToParts` and `formatOnScaleToParts` give the sign, the number and the unit apart. `formatOnScale` takes `signed`, and each text takes `plurals`.
  - `unitKey` gives one text for `kW·h` and `h·kW`. `unitErrorCode` gives the cause of a `UnitError`, also from a second copy of the package.
  - `Quantity<"ms" | "s">` names its units. `TimeUnit`, `DataUnit`, `isInUnits` and `unitsOfKind` go with it.
  - `add`, `sub`, `sum`, `mean`, `compare`, `min`, `max` and `formatDuration` take the HZ of the kernel. `amounts.reduce(add)` still works.
  - The table reads the names of the prefixed units (`kilowatts`), the UCUM codes of the bytes (`KiBy`) and a power with no caret (`m2`).
  - `extentSchema` takes `positive` and `nonnegative`. The JSON Schema of a unit field has a description and examples.
  - `isQuantitySchema` knows a schema after `describe`, `meta`, `refine` and a pipe.
  
  The caches of the units have a limit, thus the texts of a stranger do not fill the memory. `compare` of two amounts in one unit compares their doubles. The package has the new dependency `@mark1russell7/text` for the plural forms.
  
  MINOR: before 1.0.0, a break raises MINOR.

### Patch Changes

- d54a451: The entry `/time` of quantity now has `valueIn`, `convert` and `factorOf` over its own table, and a test holds the size of its bundle. The two entries have the new function `limitIn`, which gives the number of an extent and `Infinity` for no limit. New scales: `DURATION_NS` from nanoseconds, `BITS_1000` for bits and `BITS_PER_SECOND_1000` for the rate of a link. `formatOnScale` and `formatOnScaleToParts` show an amount with no limit as `∞ s`. The service and the algebra use these functions and have no copy of them. PATCH: new exports, and each old call gives its old result.

## 0.8.1

### Patch Changes

- d9feea0: The README tells which change is a MINOR before 1.0.0 and which change is a PATCH. A changed class of one error gets no MINOR of its own, thus it cuts off no caller. PATCH: the code does not change.

## 0.8.0

### Minor Changes

- bcaef7e: The list `TYPES` of the entry `/structure` has the types of `@mark1russell7/structures/catalog`. Before, TypeScript refused it as the argument of `checkPackage`: the result of `encode` had the type `unknown`, and not a type of JSON. Each `encode` now has the type of its JSON, for example a text. The values do not change.
  
  `INSTANT_RFC3339.encode` of `@mark1russell7/algebra` gives a `RangeError` for an instant out of the years 1 to 9999. Before, it gave `undefined`, which is not JSON.
  
  The package `@mark1russell7/quantity` has breaking changes, in one type only. A codec of your own with the type `AmountJson` must give `{ value, unit }` with two texts from `encode`.
  
  The law tests of the two packages now use `checkPackage` and `checkClaims` of `@mark1russell7/structures`. The local copy of the laws is not there now.

## 0.7.0

### Minor Changes

- 74e05e8: Each sum and each text of an amount is right, or it is a clear refusal. This release has breaking changes.
  
  - **Breaking: an absolute temperature is a point.** `add`, `sum` and `scale` throw a `UnitError` for the sum of two amounts in `degC` or `degF`, and for a multiple of one. Before, 20 °C + 20 °C was 40 °C, and in kelvins it was 586.3 K. A point and a difference in `K` give a point, in each order. Before, 20 °C + 10 K was -243.15 °C. `sub` of two points gives a difference in `K`, and a difference less a point is a `UnitError`. A `sum` with one point gives the unit of the point, and differences alone do not give a point. `mean` of points is a point as before, and `mean` of a point and an amount in `K` is a `UnitError`.
  - `formatOnScale` converts an amount with its sign. Before, -5 °C on a step of `degF` was `-41 °F`, and it is `23 °F`. A compound of two or more units with an absolute temperature is a `UnitError`.
  - The new option `convertsTo` of `unitSchema`, `quantitySchema` and `extentSchema` names the unit that each accepted amount converts to. The new function `hasValueIn` tells if `valueIn` gives a number, and it does not throw.
  
  - `format` takes the singular or the plural from the shown number. Before, 1.001 days was `1 days`, and it is `1 day`.
  - The new option `significant` of `format` gives a small number the decimal places that it needs. Money below the smallest coin shows 2 significant digits when the call has no option. Before, 0.000003 USD for each token was `$0/token`, and it is `$0.000003/token`.
  - **Breaking: a limit for the count of decimal places.** `round`, `format` and `formatOnScale` throw a `RangeError` for a count that is not a whole number from 0 to 100. The significant digits are from 1 to 100. Before, a count of 100,000,000 stopped the process for 13 seconds, and `round` accepted a count below 0.
  - The error for a sum, a product or a quotient of levels names the function `mean`. Before, it named a function that does not exist.
  
  MINOR: before 1.0.0, a refusal of a call that passed before is a breaking change.

## 0.6.3

### Patch Changes

- c5245a3: The new entry `@mark1russell7/quantity/structure` gives the exact amounts as data with their laws. An amount has a rational value and its normal unit. Each dimension has a commutative group and a total order, and an amount of a different dimension gives a `UnitError`. The product of two amounts has the product of their dimensions. The root entry does not import the new entry.
  
  A unit that counts a thing with an inherited name, for example `{constructor}`, now has the correct count.
  
  PATCH: a new feature before 1.0.0.

## 0.6.2

### Patch Changes

- 4803bf3: `quantity(0.02, "1")` gives an amount in the unit `ratio`, and `convert` gives 2 % for it. OpenTelemetry and UCUM write `1` for a ratio with no
  unit. Before, `quantity` refused this spelling with a `UnitError`. Each other alias stays an error, and the schemas still accept only `ratio`. The
  level is PATCH: before 1.0.0, a backward-compatible feature raises PATCH.

## 0.6.1

### Patch Changes

- 481f794: A short unit text with a large exponent, for example `km^1000000000`, is no unit now. Before, it stopped the process for seconds. Then
  `tryParseUnit`, `convertible` and the schemas threw a `RangeError`. The exponents of a unit add to 99 at most, each without its sign. For a
  larger sum, `parseUnit` throws a `UnitError`, `tryParseUnit` gives `undefined`, and a schema refuses the text.
- c5150bc: The table of units has the unit `ratio`, a plain ratio with no unit. Its kind is `ratio`, and it converts to `%`, `ppm` and `ppb`. `format` prints
  only its number: `1.32`. The spelling `1` of UCUM names it. `ratio(a, b)` gives the ratio of two amounts in this unit, after an exact conversion:
  2 h to 30 min is 4. The level is PATCH: before 1.0.0, a new unit and a new export raise PATCH.

## 0.6.0

### Minor Changes

- 250ce04: `scale` refuses a factor that is not finite with a `UnitError`. Before, it gave the `RangeError` of the rational numbers.

### Patch Changes

- 250ce04: Each field of a result has a doc comment. A tool that reads the types can show this text. The values and the types do not
  change.

## 0.5.4

- An amount that shows as 0 has no sign. Before, -0.001 USD was `-$0.00`.

## 0.5.3

- The unit `micromort` is a chance of one in a million of a death. It converts to `{death}`.

## 0.5.2

- The units `cwt`, `acre` and `ha`.

## 0.5.1

- The table reads the UCUM code of each customary unit, for example `[lb_av]` and `[degF]`.

## 0.5.0

- **Breaking:** `whyNotConvertible` gives a reason for a spelling that names no unit, and `convertible` gives false. Before, each of them threw a `UnitError`. `convert`, `convertExact` and `factorOf` still throw it.

## 0.4.8

- The units `BTU` (the international unit) and `MJ`. Version 0.4.7 had only the new address of the repository.

## 0.4.6

- `factorOf(from, to)` gives the factor of a pair of units as a double, and the unit system keeps it.

## 0.4.5

- `atomAbove(unit, base)` gives the one atom above the slash of a unit.

## 0.4.4

- A spelling that each object inherits, for example `toString`, is no unit. Before, `parseUnit` threw a `TypeError` for it.

## 0.4.3

- `multiplyUnits`, `divideUnits`, `multiply` and `divide` give the product and the quotient of two units and of two amounts.

## 0.4.2

- The units of feeds of public data, for example `Sv`, `hPa`, `ppm` and `nT`, and the currencies `EUR`, `GBP`, `CHF`, `SEK` and `JPY`.
- The field `apart` of an atom keeps units of one vector apart: a currency does not convert to a different currency.

## 0.4.1

- The entry `/time` has the times, the frequencies and the units with no dimension. `unitSystem(atoms, spellings)` makes the functions of a table.

## 0.4.0

- **Breaking:** the electric current is a seventh base. The new kinds are `current`, `voltage`, `charge`, `resistance` and `energy-price`.

The commits of the repository tell about the versions before 0.4.0.
