import { TrueBalanceValidationError, type TBPlanning } from "./types";

/** Strict, timezone-independent date-only arithmetic (YYYY-MM-DD). */

export interface DateOnly { year: number; month: number; day: number }

export function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

export function daysInMonth(year: number, month: number): number {
  const lengths = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return lengths[month - 1];
}

export function parseDateOnly(value: string, field = "date"): DateOnly {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    throw new TrueBalanceValidationError("INVALID_DATE", `Invalid date: ${value} (expected YYYY-MM-DD)`, field);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new TrueBalanceValidationError("INVALID_DATE", `Invalid date: ${value} (no such calendar day)`, field);
  }
  return { year, month, day };
}

export function formatDateOnly(d: DateOnly): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(d.year, 4)}-${pad(d.month)}-${pad(d.day)}`;
}

/** Days since civil epoch (Howard Hinnant's algorithm); no Date/timezone involved. */
export function toEpochDays(d: DateOnly): number {
  const y = d.month <= 2 ? d.year - 1 : d.year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = (d.month + 9) % 12;
  const doy = Math.floor((153 * mp + 2) / 5) + d.day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe;
}

export function fromEpochDays(z: number): DateOnly {
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  );
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  return { year: month <= 2 ? y + 1 : y, month, day };
}

export function addDays(value: string, days: number): string {
  if (!Number.isSafeInteger(days)) {
    throw new TrueBalanceValidationError("INVALID_DAYS", `Invalid day offset: ${days}`);
  }
  return formatDateOnly(fromEpochDays(toEpochDays(parseDateOnly(value)) + days));
}

/** Signed whole days from a to b (b - a). */
export function diffDays(a: string, b: string): number {
  return toEpochDays(parseDateOnly(b)) - toEpochDays(parseDateOnly(a));
}

function clampedDate(year: number, month: number, day: number): DateOnly {
  return { year, month, day: Math.min(day, daysInMonth(year, month)) };
}

/**
 * Remaining spending days for a planning cycle.
 * Cycle is [asOf, cycleEndExclusive) when includeAsOf (default), else (asOf, cycleEndExclusive).
 * Expected future income (e.g. salary on payday) is never counted as cash;
 * payday only bounds the spending period.
 */
export function remainingSpendingDays(asOf: string, planning: TBPlanning): number {
  const start = parseDateOnly(asOf, "asOf");
  let cycleEnd: DateOnly;
  if (planning.mode === "calendar_month") {
    cycleEnd = start.month === 12
      ? { year: start.year + 1, month: 1, day: 1 }
      : { year: start.year, month: start.month + 1, day: 1 };
  } else if (planning.mode === "explicit_cycle") {
    if (!planning.cycleEndExclusiveOn) {
      throw new TrueBalanceValidationError(
        "INSUFFICIENT_INFORMATION",
        "explicit_cycle planning requires cycleEndExclusiveOn",
        "planning.cycleEndExclusiveOn",
      );
    }
    cycleEnd = parseDateOnly(planning.cycleEndExclusiveOn, "planning.cycleEndExclusiveOn");
  } else {
    // payday
    if (planning.cycleEndExclusiveOn) {
      cycleEnd = parseDateOnly(planning.cycleEndExclusiveOn, "planning.cycleEndExclusiveOn");
    } else if (planning.paydayDayOfMonth !== undefined) {
      const pd = planning.paydayDayOfMonth;
      if (!Number.isSafeInteger(pd) || pd < 1 || pd > 31) {
        throw new TrueBalanceValidationError("INVALID_PAYDAY", `Invalid paydayDayOfMonth: ${pd}`);
      }
      // Next payday strictly after asOf; a payday today ends the old cycle today,
      // so the new cycle runs to next month's payday.
      let candidate = clampedDate(start.year, start.month, pd);
      if (toEpochDays(candidate) <= toEpochDays(start)) {
        candidate = start.month === 12
          ? clampedDate(start.year + 1, 1, pd)
          : clampedDate(start.year, start.month + 1, pd);
      }
      cycleEnd = candidate;
    } else {
      throw new TrueBalanceValidationError(
        "INSUFFICIENT_INFORMATION",
        "payday planning requires paydayDayOfMonth or cycleEndExclusiveOn",
        "planning",
      );
    }
  }
  const span = toEpochDays(cycleEnd) - toEpochDays(start);
  if (span < 0) {
    throw new TrueBalanceValidationError("INVALID_CYCLE", "Cycle end is before asOf", "planning");
  }
  const include = planning.includeAsOf ?? true;
  return include ? span : Math.max(span - 1, 0);
}
