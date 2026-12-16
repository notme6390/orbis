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
  const paise = Number(whole) * 100 + Number(frac.padEnd(2, "0"));
  if (!Number.isSafeInteger(paise)) throw new Error("Amount too large");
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

export const add = (...vals: Paise[]): Paise => assertPaise(vals.reduce((a, b) => a + assertPaise(b), 0));
export const sub = (a: Paise, b: Paise): Paise => assertPaise(a - b);
export const mulQty = (unitPaise: Paise, qty: number): Paise => {
  if (!Number.isSafeInteger(qty) || qty < 0) throw new Error("Quantity must be a non-negative integer");
  return assertPaise(unitPaise * qty);
};

/** Percentage of an amount using basis points (5% = 500), rounded half-up to nearest paise. */
export function percentOf(amountPaise: Paise, basisPoints: number): Paise {
  if (!Number.isSafeInteger(basisPoints) || basisPoints < 0) throw new Error("basisPoints must be a non-negative integer");
  const numerator = BigInt(amountPaise) * BigInt(basisPoints);
  const denom = 10000n;
  const rounded = numerator >= 0n
    ? (numerator + denom / 2n) / denom
    : -((-numerator + denom / 2n) / denom);
  return Number(rounded);
}

/** Ratio as percent number (e.g. 80 for 80%), or null when denominator is 0. */
export function percentRatio(numerator: Paise, denominator: Paise): number | null {
  if (denominator === 0) return null;
  return (numerator / denominator) * 100;
}

export function formatPercent(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return "—";
  return `${ratio.toFixed(ratio % 1 === 0 ? 0 : 1)}%`;
}

/** Escape a CSV cell, including formula-injection neutralization. */
export function csvCell(value: string | number): string {
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  if (/[",\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}
export function toCsv(rows: (string | number)[][]): string {
  return rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** Parse CSV text (RFC4180-ish: quotes, commas, CRLF). Returns rows of strings. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else inQuotes = false; }
      else cell += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((v) => v.trim() !== "")) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((v) => v.trim() !== "")) rows.push(row);
  return rows;
}
