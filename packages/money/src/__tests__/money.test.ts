import { describe, it, expect } from "vitest";
import { parseRupees, formatINR, percentOf, percentRatio, formatPercent, toCsv, parseCsv, csvCell } from "../index";

describe("money arithmetic", () => {
  it("parses rupees to paise exactly", () => {
    expect(parseRupees("346.50")).toBe(34650);
    expect(parseRupees("₹1,234.5")).toBe(123450);
    expect(parseRupees("10000")).toBe(1000000);
    expect(() => parseRupees("10.999")).toThrow();
    expect(() => parseRupees("abc")).toThrow();
  });
  it("formats Indian grouping", () => {
    expect(formatINR(3200000)).toBe("₹32,000");
    expect(formatINR(34650)).toBe("₹346.50");
    expect(formatINR(123456789)).toBe("₹12,34,567.89");
    expect(formatINR(-50000)).toBe("−₹500");
  });
  it("percentOf uses basis points, half-up", () => {
    expect(percentOf(33000, 500)).toBe(1650); // 5% of ₹330 = ₹16.50
    expect(percentOf(101, 5000)).toBe(51); // 50% of ₹1.01 rounds half-up
  });
  it("zero denominator ratio is null and displays —", () => {
    expect(percentRatio(100, 0)).toBeNull();
    expect(formatPercent(null)).toBe("—");
    expect(formatPercent(80)).toBe("80%");
  });
  it("CSV escapes formula injection and round-trips", () => {
    expect(csvCell("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(csvCell("@cmd")).toBe("'@cmd");
    const csv = toCsv([["a", "b,c"], ["=x", 'q"q']]);
    expect(parseCsv(csv)).toEqual([["a", "b,c"], ["'=x", 'q"q']]);
  });
});
