/**
 * @orbis/money — exact money arithmetic.
 * All money is integer paise (₹1 = 100 paise). No floating-point money.
 * Amounts are `number` paise within Number.MAX_SAFE_INTEGER (≈ ₹90 trillion),
 * validated on parse; formatting/parsing never uses float division for value.
 */
export type Paise = number;

export function assertPaise(v: number, label = "amount"): Paise {
  if (!Number.isSafeInteger(v)) throw new Error(`${label} must be integer paise, got ${v}`);
  return v;
}

/** Parse a user-entered rupee string like "1,234.50" or "₹500" into paise. Throws on invalid. */
export function parseRupees(input: string): Paise {
  const cleaned = input.trim().replace(/[₹,\s]/g, "");
  if (!/^-?\d+(\.\d{1,2})?$/.test(cleaned)) throw new Error(`Invalid amount: "${input}"`);
  const negative = cleaned.startsWith("-");
  const [whole, frac = ""] = cleaned.replace("-", "").split(".");
  const paiseBig = BigInt(whole) * 100n + BigInt(frac.padEnd(2, "0") || "0");
  if (paiseBig > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Amount too large");
  const paise = Number(paiseBig);
  return negative ? -paise : paise;
}

/** Format paise as Indian-grouped rupees: 123456789 -> "₹12,34,567.89" */
export function formatINR(paise: Paise, opts: { decimals?: boolean; sign?: boolean } = {}): string {
  assertPaise(paise);
  const decimals = opts.decimals ?? paise % 100 !== 0;
  const sign = paise < 0 ? "−" : opts.sign && paise > 0 ? "+" : "";
  const abs = Math.abs(paise);
  const rupees = Math.floor(abs / 100);
  const rem = abs % 100;
  const grouped = groupIndian(rupees);
  return `${sign}₹${grouped}${decimals ? "." + String(rem).padStart(2, "0") : ""}`;
}

export function groupIndian(n: number): string {
  const s = String(n);
  if (s.length <= 3) return s;
  const last3 = s.slice(-3);
  let rest = s.slice(0, -3);
  const parts: string[] = [];
  while (rest.length > 2) { parts.unshift(rest.slice(-2)); rest = rest.slice(0, -2); }
  if (rest) parts.unshift(rest);
  return [...parts, last3].join(",");
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
function bigToPaise(v: bigint, label = "amount"): Paise {
  if (v > MAX_SAFE || v < -MAX_SAFE) throw new Error(`${label} exceeds safe integer paise range`);
  return Number(v);
}
export const add = (...vals: Paise[]): Paise =>
  bigToPaise(vals.reduce((a, b) => a + BigInt(assertPaise(b)), 0n));
export const sub = (a: Paise, b: Paise): Paise =>
  bigToPaise(BigInt(assertPaise(a)) - BigInt(assertPaise(b)));
export const mulQty = (unitPaise: Paise, qty: number): Paise => {
  assertPaise(unitPaise, "unit price");
  if (!Number.isSafeInteger(qty) || qty < 0) throw new Error("Quantity must be a non-negative integer");
  return bigToPaise(BigInt(unitPaise) * BigInt(qty), "line subtotal");
};

/**
 * Exact largest-remainder allocation of `totalPaise` across line subtotals.
 * BigInt only — no floating-point intermediates (ORB-006). Ties break by
 * larger exact remainder, then larger line, then lower index (deterministic;
 * mirrors the SQL allocation ordering by remainder desc).
 */
export function allocateProportional(totalPaise: Paise, lineSubtotals: Paise[]): Paise[] {
  assertPaise(totalPaise, "allocation total");
  if (totalPaise < 0) throw new Error("Allocation total cannot be negative");
  lineSubtotals.forEach((v) => { assertPaise(v, "line subtotal"); if (v < 0) throw new Error("Line subtotal cannot be negative"); });
  const subtotal = lineSubtotals.reduce((a, b) => a + BigInt(b), 0n);
  if (subtotal === 0n) {
    if (totalPaise !== 0) throw new Error("Cannot allocate a positive total over zero subtotal");
    return lineSubtotals.map(() => 0);
  }
  if (BigInt(totalPaise) > subtotal) throw new Error("Allocation total exceeds subtotal");
  const parts = lineSubtotals.map((line, i) => {
    const num = BigInt(totalPaise) * BigInt(line);
    return { i, base: num / subtotal, rem: num % subtotal, line };
  });
  const alloc = parts.map((x) => x.base);
  let remainder = BigInt(totalPaise) - alloc.reduce((a, b) => a + b, 0n);
  const order = [...parts].sort((a, b) =>
    a.rem !== b.rem ? (a.rem > b.rem ? -1 : 1) : b.line - a.line || a.i - b.i);
  for (const o of order) { if (remainder <= 0n) break; alloc[o.i] += 1n; remainder -= 1n; }
  return alloc.map((v) => Number(v));
}

/** Percentage of an amount using basis points (5% = 500), rounded half-up to nearest paise. */
export function percentOf(amountPaise: Paise, basisPoints: number): Paise {
  assertPaise(amountPaise);
  if (!Number.isSafeInteger(basisPoints) || basisPoints < 0) throw new Error("basisPoints must be a non-negative integer");
  const numerator = BigInt(amountPaise) * BigInt(basisPoints);
  const denom = 10000n;
  const rounded = numerator >= 0n
    ? (numerator + denom / 2n) / denom
    : -((-numerator + denom / 2n) / denom);
  return bigToPaise(rounded, "percentage amount");
}

/** Ratio as percent number (e.g. 80 for 80%), or null when denominator is 0. */
export function percentRatio(numerator: Paise, denominator: Paise): number | null {
  assertPaise(numerator, "ratio numerator");
  assertPaise(denominator, "ratio denominator");
  if (denominator === 0) return null;
  return (numerator / denominator) * 100;
}

export function formatPercent(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return "—";
  return `${ratio.toFixed(ratio % 1 === 0 ? 0 : 1)}%`;
}

/** Escape a CSV cell, including formula-injection neutralization. */
export function csvCell(value: string | number): string {
  // Typed numbers are never formulas: a negative amount_paise must export
  // as -500, not the text '-500. Only string cells are neutralized,
  // including when whitespace precedes the formula character.
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`CSV number cell must be finite, got ${value}`);
    return String(value);
  }
  let s = value;
  if (/^\s*[=+\-@|]/.test(s) || /^[\t\r]/.test(s)) s = "'" + s;
  if (/[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}
export function toCsv(rows: (string | number)[][]): string {
  return rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** Parse CSV text (RFC4180-ish: quotes, commas, CRLF). Returns rows of strings. */
export function parseCsv(text: string): string[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // Excel BOM
  const rows: string[][] = [];
  let row: string[] = [], cell = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else inQuotes = false; }
      else cell += c;
    } else if (c === '"' && cell === "") inQuotes = true;
    else if (c === '"') cell += c; // quote inside an unquoted field is literal
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((v) => v.trim() !== "")) rows.push(row);
      row = [];
    } else cell += c;
  }
  if (inQuotes) throw new Error("Unterminated quoted CSV field");
  row.push(cell);
  if (row.some((v) => v.trim() !== "")) rows.push(row);
  return rows;
}
