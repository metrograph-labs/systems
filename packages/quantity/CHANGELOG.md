# @mark1russell7/quantity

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
