import { random } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import {
  ATOMS,
  BYTES_1024,
  DURATION_MS,
  convert,
  format,
  formatDuration,
  formatOnScale,
  kindOf,
  parseQuantity,
  parseUnit,
  quantity,
  round,
} from "./index.ts";

describe("parseQuantity", () => {
  it.each([
    ["1.5 KiB", 1.5, "KiB"],
    ["1.5KiB", 1.5, "KiB"],
    ["  90 minutes ", 90, "min"],
    ["7,875 s", 7875, "s"],
    ["1e3 ms", 1000, "ms"],
    [".5 h", 0.5, "h"],
    ["+3 d", 3, "d"],
    ["-5 °C", -5, "degC"],
    ["\u22125°C", -5, "degC"],
    ["72°F", 72, "degF"],
    ["34.5%", 34.5, "%"],
    ["70% of 1RM", 70, "%{1RM}"],
    ["120/min", 120, "/min"],
    ["65 mph", 65, "mi/h"],
    ["5 kcal/(h·kg)", 5, "kcal/(h·kg)"],
    ["12 {rep}", 12, "{rep}"],
    ["1.32", 1.32, "ratio"],
    ["$1,234.56", 1234.56, "USD"],
    ["-$42.49", -42.49, "USD"],
    ["$500/mo", 500, "USD/mo"],
    ["€1.85/L", 1.85, "EUR/L"],
    ["$0.000003/{token}", 0.000003, "USD/{token}"],
    ["12.50 CHF", 12.5, "CHF"],
    ["12.50 USD", 12.5, "USD"],
    ["2 h 11 min 15 s", 7875, "s"],
    ["2h 11min 15s", 7875, "s"],
    ["-1 h 30 min", -90, "min"],
    ["2 days 3 h", 51, "h"],
    ["1 min 2.5 s", 62.5, "s"],
    ["1 year 2 months", 14, "mo"],
    ["5 ft 10 in", 70, "in"],
    ["-0 s", 0, "s"],
  ])("reads %j", (text, value, unit) => {
    expect(parseQuantity(text)).toEqual({ value, unit });
  });

  it.each([
    "",
    " ",
    "s",
    "$",
    "-",
    "--5 s",
    "$-5",
    "5 $ 3",
    "1,5 s",
    "1,23 s",
    "1.234,5 s",
    "1.2.3 s",
    "5 1",
    "1e999 s",
    // the same number in a compound
    "1e999 h 5 min",
    `${"9".repeat(310)} h 5 m`,
    "NaN s",
    "∞ s",
    "unknown: no meter",
    "12 reps",
    "$5k",
    "$1,234.50 tax",
    "$5^2",
    "3 h 2 days",
    "2 h 3 h",
    "1.5 h 30 min",
    "2 h 5 kg",
    "1 d 2 jiffies",
    "1 °C 2 K",
    "2 h 5",
    "2 h and 5 min",
    `1 ${"m·".repeat(200)}m`,
    `${"9".repeat(400)} s`,
  ])("gives undefined for %j", (text) => {
    expect(parseQuantity(text)).toBeUndefined();
  });

  it("reads back the text of an amount in each unit of the table", () => {
    for (const { symbol } of ATOMS) {
      // a count has the text of a plain number
      if (kindOf(symbol) === "count" && symbol === "count") continue;
      const amount = quantity(12.25, symbol);
      expect(parseQuantity(format(amount)), format(amount)).toEqual(round(amount, symbol === "JPY" ? 0 : 2));
    }
  });

  it("reads back the amount that a text shows, for random amounts", () => {
    const draw = random("parse of a written amount");
    for (let index = 0; index < 500; index += 1) {
      const value = Number(((draw.next() - 0.3) * 10 ** draw.int(0, 9)).toFixed(2));
      for (const unit of ["s", "USD", "USD/mo", "kg", "%", "degF", "Mbit/s", "mL/(min·kg)"]) {
        const amount = quantity(value === 0 ? 0 : value, unit);
        expect(parseQuantity(format(amount)), format(amount)).toEqual(amount);
      }
      const bytes = quantity(Math.round(Math.abs(value) * 1000), "B");
      const text = formatOnScale(bytes, BYTES_1024);
      expect(formatOnScale(parseQuantity(text) ?? bytes, BYTES_1024)).toBe(text);
    }
  });

  it("reads back a duration to its last part", () => {
    for (const seconds of [1, 45, 60, 61, 3599, 3600, 7875, 86_399, 86_400, 97_200, 1_000_000]) {
      const text = formatDuration(quantity(seconds, "s"), 4);
      expect(convert(parseQuantity(text) ?? quantity(0, "s"), "s").value, text).toBe(seconds);
      const short = formatOnScale(quantity(seconds, "s"), DURATION_MS);
      expect(formatOnScale(parseQuantity(short) ?? quantity(0, "s"), DURATION_MS), short).toBe(short);
    }
  });

  it("gives a canonical unit, and no amount for a long text", () => {
    expect(parseUnit(parseQuantity("3 hr")?.unit ?? "").symbol).toBe("h");
    // work that grows with the square of the length takes minutes here, thus the time limit of the test run finds it
    for (const text of ["1".repeat(1e6), "1 h ".repeat(1e5), `${"1,".repeat(160)}`, " ".repeat(1e6)]) expect(parseQuantity(text)).toBeUndefined();
  });
});
