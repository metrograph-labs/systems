# @mark1russell7/quantity

Amounts in typed units, with exact arithmetic. A `Quantity` is `{ value, unit }`, and its unit is always canonical:

```json
{ "value": 7200, "unit": "s" }
{ "value": -84.12, "unit": "USD" }
{ "value": 3, "unit": "{set}/wk" }
```

## What the package does

- **Dimensions.** A dimension is an exponent vector over seven bases: time, length, mass, temperature, data, money and electric current. Counts and ratios have no dimension, as in SI. Thus a duration times a count is still a duration.
- **Units that stay apart.** Some units have the same vector, but a conversion between them has no meaning. Each currency is money with its own name, because currencies have no fixed rate: `EUR` does not convert to `USD`. A sievert is a weighted dose, thus `Sv` is not `Gy`. A radiance per steradian (`nW/(cm^2·sr)`) is not an irradiance. `whyNotConvertible` gives the reason.
- **Kinds.** A kind names a dimension that a schema can ask for, for example `time`, `money`, `data-rate` and `transfer-rate`. A value of 8 GT/s is a transfer rate, not a clock.
- **A kind is not a promise to convert.** The kind `time` has `s/{request}` and `jiffy` too, and neither has a value in `s` of its own. The option `convertsTo` of the schemas names the unit that each accepted amount converts to: `quantitySchema("time", { convertsTo: "s" })`. The guard `hasValueIn(amount, "s")` tells the same for one amount, and it does not throw.
- **A count and a ratio.** Each is a plain number with no dimension, thus `count` converts to `ratio` and to `%`. Their kinds stay apart, because a kind tells how a field is meant. `quantitySchema("count")` refuses a `%`, a quotient of two lengths (`m/km`) and an exchange rate (`USD/EUR`). In a product, a plain number goes away: `count` times `s` is `s`.
- **Electricity.** The kinds `current` (`A`), `voltage` (`V`), `charge` (`Ah`) and `resistance` (`ohm`) measure a circuit. A volt times an ampere is a watt, exactly. The kind `energy-price` is a price of energy, for example `USD/kWh`.
- **Units.** The grammar of a unit is similar to UCUM, with easy symbols: `h`, `min`, `tbsp`, `fl oz`, `kcal/(h·kg)`. A unit has one `/` at most, and all that follows it divides. The UCUM `.` between two factors is a `·`, thus `nW/(cm^2.sr)` is `nW/(cm^2·sr)`, and `Cel` is `degC`. An exponent can have no caret, as in UCUM: `m2` and `m.s-2`. `By` and its prefixes are bytes.
- **One difference from UCUM.** UCUM reads `kcal/h.kg` from left to right, as (`kcal/h`)·`kg`. This package reads each factor after the slash as a divisor: `kcal/(h·kg)`. Put a factor of the numerator before the slash, and the two readings agree.
- **Unit texts from others.** The exponents of a unit add to 99 at most, each without its sign. Its text has 256 characters at most, and the name in braces has 64. `parseUnit` refuses a larger sum with a `UnitError`, before it calculates the exact factor. Thus a short text, for example `km^1000000000`, costs nothing, and `tryParseUnit` and the schemas do not throw for it.
- **Units of public data.** The table has the units of feeds of public data: `MW`, `GWh`, `uSv/h`, `ug/m^3`, `hPa`, `Bq/m^3`, `ppm`, `ppb`, `mHz`, `nT` and `dB`. Its currencies are `USD`, `EUR`, `GBP`, `CHF`, `SEK` and `JPY`. The micro of a unit is `u` in its symbol, and the table reads `µ`, `μ` and `mcg` too. Each prefixed unit is an atom of its own, and it reads its name too: `kilowatts`.
- **Energy of fuel.** The table has the megajoule `MJ` and the international British thermal unit `BTU`, which is 1055.05585262 J exactly. It reads `Btu` too. Thus `BTU/h` converts to `W`, and `MJ/kg` converts to `kJ/kg`.
- **Units of crops and land.** The table has the US hundredweight `cwt` (100 lb exactly), the international acre `acre` (4840 square yards exactly, 4046.8564224 m²) and the hectare `ha`. Thus a crop yield of USDA NASS in `cwt/acre` converts to `kg/m^2`. Since 0.5.2.
- **Two families of heat units.** `cal` and `kcal` are thermochemical (4.184 J), and `BTU` is the international (IT) unit. Each is the usual unit of its trade. Thus 1 BTU is 0.252164 kcal here, and a handbook that uses one family gives 0.251996.
- **BTU in UCUM.** UCUM gives the code `[Btu_IT]` to this unit, and the table reads it as `BTU`. A different BTU is a new atom, for example `BTU_th`. A change of the factor of `BTU` is a breaking change.
- **UCUM codes of customary units.** The table reads the UCUM code of each customary unit as an alias, with the same factor by the definitions of UCUM. The codes are `[in_i]`, `[ft_i]`, `[yd_i]` and `[mi_i]` for length, and `[oz_av]`, `[lb_av]` and `[scwt_av]` (`cwt`) for mass. For volume, they are `[tsp_us]`, `[tbs_us]`, `[foz_us]`, `[cup_us]`, `[pt_us]`, `[qt_us]` and `[gal_us]`. The codes `har` and `[degF]` are `ha` and `degF`. Thus `USD/[lb_av]` is `USD/lb`.
- **Annotations.** An annotation names what a unit counts: `{rep}` counts reps, and `%{1RM}` is a percentage of a one-rep max. A conversion joins only units that count the same thing: bpm is not Hz, and `{rep}` is not `count`. A share of a thing is not a count of it: `%{1RM}` does not convert to `{1RM}`. A named temperature stays a point: 37 `degC{body}` is 98.6 `degF{body}`.
- **Units of risk.** The micromort (`micromort`) is a chance of one in a million of a death, and it converts to `{death}`. The unit of a risk holds its scale: `{death}/{event}` times `{event}/yr` is `{death}/yr`. That value divided by `{person}` converts to `micromort/(yr·{person})`, and a sum of two scales fails. Since 0.5.3.
- **Exact conversions.** Each factor is a rational over bigint (`units.ts`). Thus a decimal input converts exactly, and money adds to the cent. `toNanoseconds` gives a whole number of nanoseconds, or it refuses the value. A jiffy depends on the HZ of the kernel, and the package does not guess it. Each operation takes it as the last argument: `add(a, b, { hz: 250 })`.
- **Each result is an amount.** A result has a finite value and a canonical unit. A value past the largest double is a `RangeError`, and not `Infinity`. `round` keeps the cents of money, and a half goes away from 0. A price for one thing, for example `USD/{token}`, keeps each digit.
- **Exact arithmetic.** The package also exports the arithmetic of [`@mark1russell7/rational`](https://www.npmjs.com/package/@mark1russell7/rational) as `rationals` (`add`, `mul`, `div`, `pow`, `floor`, `ceil`, `cmp`). For example, 0.2 s × 1023 is exactly 204.6 s. `toNumber` gives the nearest double, thus each conversion rounds correctly.
- **Products of units.** `multiplyUnits` and `divideUnits` give the canonical spelling of a product and of a quotient. The exponents of one factor add, and a factor with the exponent 0 cancels. Thus `{request}/s` times `{core}·ms/{request}` is `{core}·ms/s`, and that unit converts to `{core}`. `multiply` and `divide` do the same for two amounts, exactly for decimal inputs. A product refuses an absolute temperature and a level.
- **Temperatures are points.** An amount in `degC` or `degF` is a point on a scale, and an amount in `K` is a difference. A point and a difference give a point, in each order: 20 `degC` and 10 `K` give 30 `degC`. Two points give a difference: 20 `degC` less 15 `degC` is 5 `K`. The sum of two points and a multiple of a point have no meaning, thus `add`, `sum` and `scale` throw a `UnitError`.
- **The mean of temperatures.** The mean of points is a point, and the mean of a point and an amount in `K` is a `UnitError`. An amount in `K` has no mark of its own, thus do not convert a point to `K` before a sum.
- **A ratio with no unit.** `ratio(a, b)` gives the ratio of two amounts in the unit `ratio`: 2 h to 30 min is 4. It converts the amounts first, and `divide` does not. `format` prints only the number: `1.32`.
- **The unit `ratio`.** A `ratio` converts to `%` and `ppm`, its kind is `ratio`, and `1` of UCUM and OpenTelemetry is another spelling of it. `quantity(0.02, "1")` gives an amount in `ratio`, thus a page converts the value of a metric to `%` with no step of its own. Its field in a schema is `quantitySchema("ratio")`.
- **The atom above the slash.** `atomAbove(unit, base)` gives the one atom above the slash of a unit when its dimension is the base alone. Thus it gives `USD` for `USD/wk` with the base `money`, and undefined for `USD^2` or `USD·kg/lb`. It takes a parsed unit of any unit system, or a spelling.
- **Canonical spellings.** `unitSchema` and `quantitySchema` refuse an alias, and they give the spelling to write ("write h, not hr"). `canonicalUnit` reads the spellings of other systems, for example `kcal/hr·kg`, `mi/hr` and `dBASPL`.
- **One key for one unit.** A canonical spelling keeps the order of its factors, thus `kW·h` and `h·kW` are two canonical spellings. `unitKey` gives one text for the two. Use it to compare units or as the key of a map.
- **Refusals have a code.** A `UnitError` has the field `code`, for example `unknown-unit`, `not-canonical` or `not-convertible`. `unitErrorCode(error)` reads it, also from the error of a second copy of the package. A message shows 60 characters of a refused text at most, with each control character as an escape.
- **Typed units.** `Quantity<"ms" | "s">` is an amount in one of two units, and the compiler refuses each other one. `TimeUnit` and `DataUnit` are the symbols of the times and of the data. The guard `isInUnits(amount, TIME_UNIT_SYMBOLS)` gives an amount that type. `unitsOfKind(kind)` lists the atoms of a kind.
- **No limit, and unknown.** A value with no limit is `{ "value": "infinite", "unit": "s" }` (`extentSchema`). A value that nobody can give has its reason (`unknownSchema`). A sound level averages by its energy (`mean`). `limitIn(extent, "ms")` gives the number of each extent, and `Infinity` for an extent with no limit. Thus a timer or a comparison needs no case of its own.
- **One way to print.** `format` and `formatDuration` print each amount: `$1,234.56`, `€42.50/MWh`, `12.50 CHF`, `72°F`, `410 ppm`, `8 mph`, `12 reps`, `1 h 30 min`. A currency without a symbol prints its code after the number. The word agrees with the shown number: 1.001 `d` is `1 day`. An amount with no limit has the same form: `$∞/mo`. `formatDuration` shows a time below 1 s in `ms`, `us` or `ns`, and only a time below 0.005 `ns` shows as 0.
- **Words.** A counted thing has the English plural: `12 queries`. The option `plurals` of `format` gives the form of a name that the rules do not know: `{ plurals: { cactus: "cacti" } }`.
- **Parts of a text.** `formatToParts` and `formatOnScaleToParts` give the sign, the number and the unit apart, as `Intl.NumberFormat` does. Thus a page does not cut a text. The joined parts are the text.
- **From a text to an amount.** `parseQuantity` reads `1.5 KiB`, `$1,234.56/mo`, `72°F` and `2 h 11 min 15 s`. It gives undefined for a text that is no amount. It reads the shown digits, thus the digits that a rounding took away do not come back.
- **Small numbers.** The option `significant` of `format` gives a small number the decimal places that it needs: `format(quantity(0.0336, "USD/h"), { significant: 3 })` is `$0.0336/h`. The whole part always shows in full, and money keeps its cents. Without an option, money below the smallest coin shows 2 significant digits: `$0.000003/token`. Thus a price that is not 0 does not show as `$0`. A count of decimal places is a whole number from 0 to 100, and each other count is a `RangeError` at once.
- **Scales.** `formatOnScale` prints an amount in the unit of a scale that fits it: `1.5 KiB`, `3.5 ms`, `2 min 5 s`. A scale is data. The package has scales for bytes (`BYTES_1024`, `BYTES_1000`), for bits (`BITS_1000`), for the rate of a link (`BITS_PER_SECOND_1000`) and for times (`DURATION_MS`, `DURATION_NS`). `DURATION_NS` starts at nanoseconds: 4200 ns is `4.2 µs`, and `DURATION_MS` shows it as `0 ms`. An amount with no limit shows in its own unit: `∞ s`. The units of a compound go from the largest to the smallest, and each other order is a `RangeError`. The text shows the symbol of each unit, so 1024 bytes print as `KiB`, and `KB` is 1000 bytes.

`isQuantitySchema` tells if a schema is the schema of a quantity, also after `describe`, `meta` or `refine`. A generator of SQL can then give the value and the unit a column each.

The JSON Schema of a unit field has a description and examples of its kind. Thus a form or a language model does not guess the units. An empty list of kinds is a `RangeError`.

## Installation

```sh
pnpm add @mark1russell7/quantity
```

The root entry has the amounts, the units and the arithmetic. It does not import `zod`.

The schemas are in the entry `@mark1russell7/quantity/schema`. That entry uses `zod` as an optional peer dependency. The schemas of the package are then parts of the schemas of the application, with one copy of `zod`.

```sh
pnpm add @mark1russell7/quantity zod
```

The entry `@mark1russell7/quantity/time` has a smaller table: the times, the frequencies and the units with no dimension (`count`, `ratio`, `%`, `ppm`, `ppb`, `dBA`, `dB`). It converts these units exactly, as the root entry does. A bundle for a browser that converts only times and counts uses this entry. Its code is smaller than the code of the full table. A unit outside the table, for example `m` or `USD`, gives a `UnitError`.

That entry also has the conversions of an amount over its own table: `valueIn`, `convert`, `limitIn` and `factorOf`. With these four functions and the rational arithmetic, a minified bundle has 14.5 kB (6.0 kB after gzip). From the root entry, the same four functions give 19.4 kB (7.7 kB after gzip). The test `time-size.test.ts` makes the two bundles and compares them.

`unitSystem(atoms, spellings)` makes the functions of the units (`parseUnit`, `convertExact` and the others) over a table that you choose. `UNITS` is the system of the full table, and `TIME_UNITS` is the system of the entry of the times. The arithmetic, the texts and the schemas use the full table only. A whole spelling of your table must name a unit of the table, and it must have no meaning without the list.

The entry `@mark1russell7/quantity/structure` has the exact amounts and their laws. The next section tells about it. The root entry does not import it.

## The exact amount and its laws

A `Quantity` is a document: it keeps the unit that a person wrote, and its value is a double. `add` gives the sum in the unit of the first amount. Thus 30 min + 1 h is 90 min, and 1 h + 30 min is 1.5 h. As documents, the two sums are different.

The entry `/structure` has the amount itself. An `Amount` is `{ value, unit }` with an exact rational and the normal unit. Since 0.6.3.

```ts
import { quantity } from "@mark1russell7/quantity";
import { addAmounts, amountOf, multiplyAmounts, normalUnit, quantityOf } from "@mark1russell7/quantity/structure";

normalUnit("kWh"); // "m^2·g/s^2"
const half = amountOf(quantity(30, "min")); // 1800 s
const hour = amountOf(quantity(1, "h")); // 3600 s
quantityOf(addAmounts(half, hour), "min"); // { value: 90, unit: "min" }
multiplyAmounts(half, amountOf(quantity(2, "kW"))).unit; // "m^2·g/s^2", an energy
addAmounts(half, amountOf(quantity(1, "km"))); // fails: two dimensions
```

- **The normal unit is the dimension.** It has the base units (`s`, `m`, `g`, `K`, `bit`, `A`), the currencies, `Sv`, `sr` and the counts, in one order. Two units convert to each other exactly when their normal units are equal. A plain number has the normal unit `ratio`.
- **One group for each dimension.** `amountsOf("s")` gives the domain of the times, the group of their sum, their total order and the product with an exact number. The sum is commutative, and the order is total. An amount of a different dimension gives a `UnitError`.
- **The product.** The dimension of a product is the product of the dimensions. `AMOUNT_TO_DIMENSION` is this map, and the dimensions are a group under the product.
- **The sum of the documents.** `WRITTEN_TIME_ADD` is the exact sum in the unit of the first time. It states that it is not commutative, with an example. `WRITTEN_TIME_TO_AMOUNT` is the map to the normal form, and it keeps each sum.
- **Temperatures.** `amountOf` gives an absolute temperature in kelvins, and the group adds kelvins. Thus 10 °C + 10 °C gives 566.3 K, and not 20 °C. The order is the usual one.
- **Levels.** A level in decibels has no exact amount, thus `amountOf` gives a `UnitError`.

`TYPES` lists each type with its domain, its JSON and its structures. A structure is plain data with its operations and the laws that it claims. `TYPES` has the form of a type library, thus `checkPackage` of `@mark1russell7/structures/catalog` reads it. The tests give each type to `checkPackage`, which examines each claimed law on random values. `checkClaims` of the same package shows that a wrong operation breaks its law.

## Example

```ts
import { add, convert, format, quantity } from "@mark1russell7/quantity";
import { quantitySchema } from "@mark1russell7/quantity/schema";

const idle = quantity(7200, "s");
const probes = quantity(675, "s");
format(convert(add(idle, probes), "min")); // "131.25 min"

quantitySchema("time").parse({ value: 5, unit: "hr" }); // fails: write h, not hr
```

## Which version a change gets

Before 1.0.0, the range `^0.8.0` accepts each 0.8.x and not 0.9.0. Thus each MINOR cuts off all callers until they change their range. Only a break gets a MINOR.

| Change | Level |
| --- | --- |
| An export, an option or a field goes away, gets a new name or gets a narrower type. | MINOR |
| The package refuses an amount or a unit text that it accepted, and the old result was usable. | MINOR |
| A correct result changes, for example the factor of a unit. | MINOR |
| An error that the documentation names gets a different class. | MINOR, but not alone |
| An exported union gets a new member, for example a new `Kind`, `Base` or `Statistic`. | MINOR |
| The lowest version of Node.js goes up. | MINOR |
| A new unit of a `Kind` that exists, a new spelling, export or option, and each old call gives its old result. | PATCH |
| A wrong result becomes correct. | PATCH |
| A limit refuses a text that stopped the process, as in 0.6.1. | PATCH |
| An error gets the class that the documentation names, or a class with no documentation changes. | PATCH |

The class of an error is a part of the API only when this file or a doc comment names it. A refused unit is a `UnitError`. An amount that is not finite, a result past the largest double and a divisor of 0 are a `RangeError`. A wrong count of digits and an empty list of kinds are a `RangeError` too.

A changed class of one error is not a reason for a MINOR of its own: it waits for the next break. Version 0.6.0 was a MINOR for one class that no documentation named. Thus the range `^0.5.0` did not accept the repair in 0.6.1.

- When the level is not clear, the change is a break.
- A repair goes out as a PATCH before the next MINOR, thus a caller gets it with a plain update.
- Breaks wait for one another and go out in one MINOR. Its changelog has the words "has breaking changes" and names each break.
- After a MINOR, one round moves the range of each dependent. Without that round, an application gets more than one copy of the package.

## Tests

`pnpm --filter @mark1russell7/quantity test` starts the tests. `pnpm --filter @mark1russell7/quantity build` writes the package for npm into `build/`.
