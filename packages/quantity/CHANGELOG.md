# @mark1russell7/quantity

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
