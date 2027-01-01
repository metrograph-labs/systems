import { describe, expect, it } from "vitest";
import { BYTES_1000, BYTES_1024, DURATION_MS, formatDuration, formatOnScale, quantity } from "./index.ts";
import type { Scale } from "./index.ts";

const number1 = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });
const number2 = new Intl.NumberFormat("en", { maximumFractionDigits: 2 });

const KI = 1024;
const MI = KI * KI;
const GI = MI * KI;

const bytes1024 = (b: number): string => formatOnScale(quantity(b, "B"), BYTES_1024);
const ms = (t: number): string => formatOnScale(quantity(t, "ms"), DURATION_MS);

/* ---------- The texts ---------- */

describe("the texts of the scales", () => {
  it.each([
    [0, "0 B"],
    [512, "512 B"],
    [1000, "1,000 B"],
    [1023, "1,023 B"],
    [1023.96, "1 KiB"],
    [KI, "1 KiB"],
    [1536, "1.5 KiB"],
    [1_048_524, "1,023.9 KiB"],
    // the rounded amount fills the next step, thus the text is not "1,024 KiB"
    [1_048_575, "1 MiB"],
    [1_300_000, "1.2 MiB"],
    [1_572_864, "1.5 MiB"],
    [5 * GI, "5 GiB"],
    [GI * KI, "1 TiB"],
    [GI * MI, "1,024 TiB"],
    [-1536, "-1.5 KiB"],
    [-1_048_575, "-1 MiB"],
  ])("%s B is %s", (bytes, text) => {
    expect(bytes1024(bytes)).toBe(text);
  });

  it.each([
    [0, "0 ms"],
    [0.001, "0 ms"],
    [0.005, "0.01 ms"],
    [0.42, "0.42 ms"],
    [0.996, "1 ms"],
    [3.5, "3.5 ms"],
    [9.96, "10 ms"],
    [120, "120 ms"],
    [999.4, "999 ms"],
    // the rounded amount fills the next step, thus the text is not "1,000 ms"
    [999.6, "1 s"],
    [1250, "1.25 s"],
    [59_994, "59.99 s"],
    [59_995, "1 min"],
    [125_000, "2 min 5 s"],
    [3_599_499, "59 min 59 s"],
    [3_599_500, "1 h"],
    [3_700_000, "1 h 2 min"],
    [97_200_000, "1 day 3 h"],
    [-125_000, "-2 min 5 s"],
    [-0.001, "0 ms"],
  ])("%s ms is %s", (time, text) => {
    expect(ms(time)).toBe(text);
  });
});

/* ---------- The laws of a text, with no formatter as the reference ---------- */

describe("the laws of a text on a scale", () => {
  const sizes: Readonly<Record<string, number>> = { B: 1, KiB: KI, MiB: MI, GiB: GI, TiB: GI * KI };
  const order = Object.keys(sizes);
  const amounts: number[] = [];
  for (let k = 0; k < 4000; k++) amounts.push(Math.round(1.0071 ** k));
  for (const base of [KI, MI, GI]) for (const f of [0.9999, 0.99995, 0.99996, 1, 1.05, 999.94, 1023.94, 1023.96]) amounts.push(Math.round(base * f));

  it("shows the nearest number of its step, and never a full next step", () => {
    for (const bytes of amounts) {
      const [shown = "", unit = ""] = bytes1024(bytes).split(" ");
      const value = Number(shown.replaceAll(",", ""));
      const size = sizes[unit] as number;
      expect(Math.abs(value * size - bytes), `${bytes} B: ${shown} ${unit}`).toBeLessThanOrEqual(0.05 * size * (1 + 1e-12));
      if (unit !== order.at(-1)) expect(value, `${bytes} B`).toBeLessThan(1024);
      // a smaller step is full: its rounded amount is 1,024 or more
      if (unit !== "B") expect(Math.round((bytes / (size / 1024)) * 10) / 10, `${bytes} B`).toBeGreaterThanOrEqual(1024);
    }
  });

  it("gives a negative amount the text of its size with a minus", () => {
    for (const bytes of amounts) if (bytes > 0) expect(bytes1024(-bytes)).toBe(`-${bytes1024(bytes)}`);
  });

  it("does not go down when the time goes up", () => {
    // the parts of a text of a time, in ms
    const size = (text: string): number =>
      [...text.matchAll(/([\d,.]+) (ms|s|min|h|days?)/g)].reduce(
        (sum, [, shown = "", unit = ""]) => sum + Number(shown.replaceAll(",", "")) * ({ ms: 1, s: 1000, min: 60_000, h: 3_600_000 }[unit] ?? 86_400_000),
        0,
      );
    let last = 0;
    for (let k = 0; k < 3000; k++) {
      const time = 0.01 * 1.0083 ** k;
      const shown = size(ms(time));
      expect(shown, `${time} ms: ${ms(time)}`).toBeGreaterThanOrEqual(last);
      last = shown;
    }
  });
});

/* ---------- The scale itself ---------- */

describe("formatOnScale", () => {
  it("gives the steps of 1000 with the symbols of quantity", () => {
    const bytes1000 = (b: number) => formatOnScale(quantity(b, "B"), BYTES_1000);
    expect([999, 1000, 1500, 999_960, 2_500_000_000, 3e12].map(bytes1000)).toEqual([
      "999 B",
      "1 kB",
      "1.5 kB",
      "1 MB",
      "2.5 GB",
      "3 TB",
    ]);
  });

  it("starts from an amount in any unit of the kind of the scale", () => {
    expect(formatOnScale(quantity(1.5, "KiB"), BYTES_1024)).toBe("1.5 KiB");
    expect(formatOnScale(quantity(2048, "MiB"), BYTES_1024)).toBe("2 GiB");
    expect(formatOnScale(quantity(8, "bit"), BYTES_1024)).toBe("1 B");
    expect(formatOnScale(quantity(1.25, "s"), DURATION_MS)).toBe("1.25 s");
    expect(formatOnScale(quantity(90, "min"), DURATION_MS)).toBe("1 h 30 min");
  });

  it("keeps the fixed digits of a step", () => {
    const fixed: Scale = { steps: [{ unit: "B", digits: 0 }, { unit: "KiB", digits: 1, fixed: true }] };
    expect(formatOnScale(quantity(1024, "B"), fixed)).toBe("1.0 KiB");
    expect(formatOnScale(quantity(1023, "B"), fixed)).toBe("1,023 B");
  });

  it("refuses an amount of another kind, and a scale with no step", () => {
    expect(() => formatOnScale(quantity(1, "s"), BYTES_1024)).toThrow(/cannot show s/);
    expect(() => formatOnScale(quantity(1, "B"), { steps: [] })).toThrow(RangeError);
  });

  it("rounds the exact amount of a step, with a half going up: 9995 ms is 10 s, 1005 ms is 1.01 s", () => {
    // the double 9.995 * 100 is 999.4999999999999, thus a rounding of the double gave "9.99 s" (quantity 0.3.1)
    expect(ms(9995)).toBe("10 s");
    expect(ms(1005)).toBe("1.01 s");
    for (let t = 1000; t < 60_000; t++) {
      // the hundredths of a second, rounded with integers only: floor((t + 5) / 10)
      const hundredths = Math.floor((t + 5) / 10);
      const expected = hundredths < 6000 ? `${number2.format(hundredths / 100)} s` : "1 min";
      expect(ms(t), `${t} ms`).toBe(expected);
    }
  });

  it("rounds the exact amount on the steps of 1000 bytes", () => {
    const bytes1000 = (b: number) => formatOnScale(quantity(b, "B"), BYTES_1000);
    for (let b = 1000; b < 100_000; b++) {
      const tenths = Math.floor((b + 50) / 100);
      expect(bytes1000(b), `${b} B`).toBe(`${number1.format(tenths / 10)} kB`);
    }
  });

  it("rounds the exact amount of the smallest unit of a compound", () => {
    expect(formatOnScale(quantity(62_500, "ms"), DURATION_MS)).toBe("1 min 3 s");
    expect(formatOnScale(quantity(62_499, "ms"), DURATION_MS)).toBe("1 min 2 s");
    expect(formatOnScale(quantity(0.0125, "h"), DURATION_MS)).toBe("45 s");
  });

  it("is formatDuration for a compound with no step", () => {
    for (const s of [1, 59.6, 61, 3599.6, 7875, 86_400, 97_200]) {
      const compound: Scale = { steps: [], compound: { units: ["d", "h", "min", "s"], parts: 3 } };
      expect(formatOnScale(quantity(s, "s"), compound)).toBe(formatDuration(quantity(s, "s")));
    }
  });
});
