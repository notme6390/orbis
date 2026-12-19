import { describe, it, expect } from "vitest";
import { formatINR, appAccents, tokens, radius } from "../index";
describe("Observatory design system", () => {
  it("Indian grouping, paise, sign", () => {
    expect(formatINR(12345678)).toBe("₹1,23,456.78");
    expect(formatINR(100000)).toBe("₹1,000");
    expect(formatINR(-5050)).toBe("−₹50.50");
    expect(formatINR(0)).toBe("₹0");
  });
  it("N/A never ₹0", () => { expect(formatINR(null)).toBe("N/A"); expect(formatINR(undefined)).toBe("N/A"); });
  it("rectangular radii 0/2/4/6 (010.6)", () => {
    expect(radius).toEqual({ nav: 0, badge: 2, control: 4, dialog: 6 });
  });
  it("per-app accents distinct", () => {
    expect(new Set(Object.values(appAccents)).size).toBe(3);
    expect(tokens.paper).toBeTruthy();
  });
});
