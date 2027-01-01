---
"@mark1russell7/quantity": minor
---

Each unit, each result and each text follows one rule, also for a rare input. This release has breaking changes.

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
- `convert` and `valueIn` refuse an amount that is not finite in its own unit too. Before, they gave it back. An amount with no limit is `unbounded("B")`.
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
