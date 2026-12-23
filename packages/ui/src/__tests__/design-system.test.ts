import { describe, it, expect } from "vitest";
import { formatINR, appAccents, tokens, radius, nextFocusIndex, sessionFailureMessage, navAccessibleName } from "../index";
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

describe("Stage 6 a11y/runtime helpers (010.25)", () => {
  it("focus trap wraps both directions", () => {
    expect(nextFocusIndex(3, 2, false)).toBe(0);
    expect(nextFocusIndex(3, 0, true)).toBe(2);
    expect(nextFocusIndex(3, -1, false)).toBe(0);
    expect(nextFocusIndex(0, -1, false)).toBe(-1);
  });
  it("anonymous session is silent, expired/network is explicit", () => {
    expect(sessionFailureMessage("AuthSessionMissingError")).toBeNull();
    expect(sessionFailureMessage(null)).toBeNull();
    expect(sessionFailureMessage("AuthRetryableFetchError")).toMatch(/could not be verified/);
  });
  it("Money Ledger visible label contained in accessible name", () => {
    expect(navAccessibleName("Transactions", "Ledger")).toBe("Ledger — Transactions");
  });
  it("POS/One mobile labels already contained stay unchanged", () => {
    expect(navAccessibleName("Orders & Invoices", "Orders")).toBe("Orders & Invoices");
    expect(navAccessibleName("Consolidated Overview", "Overview")).toBe("Consolidated Overview");
    expect(navAccessibleName("Owner Transfers", "Transfers")).toBe("Owner Transfers");
  });
  it("no mobile label keeps label; containment is case-insensitive", () => {
    expect(navAccessibleName("Dashboard")).toBe("Dashboard");
    expect(navAccessibleName("LEDGER", "Ledger")).toBe("LEDGER");
  });
});
