import React from "react";

/** ORBIS design tokens — midnight navy + emerald. */
export const tokens = {
  midnight: "#0F172A", emerald: "#10B981", snow: "#F8FAFC",
  slate: "#64748B", blue: "#2563EB", coffee: "#B45309",
} as const;

export function OrbitLogo({ size = 36, accent = tokens.emerald }: { size?: number; accent?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" role="img" aria-label="ORBIS logo">
      <circle cx="24" cy="24" r="9" fill={accent} />
      <ellipse cx="24" cy="24" rx="20" ry="8" fill="none" stroke={accent} strokeWidth="2.5" transform="rotate(-24 24 24)" opacity="0.85" />
      <circle cx="40" cy="14" r="3.2" fill={tokens.blue} />
    </svg>
  );
}

export function Card({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <section className={`rounded-2xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900 ${className}`}>{children}</section>;
}

export function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "pos" | "neg" }) {
  return (
    <Card>
      <p className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</p>
      <p className={`mt-1 text-2xl font-bold ${tone === "pos" ? "text-emerald-600" : tone === "neg" ? "text-red-600" : "text-slate-900 dark:text-slate-50"}`}>{value}</p>
      {sub ? <p className="mt-1 text-xs text-slate-500">{sub}</p> : null}
    </Card>
  );
}

export function EmptyState({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="rounded-2xl border border-dashed border-slate-300 p-6 text-center dark:border-slate-700">
      <p className="font-medium text-slate-700 dark:text-slate-200">{title}</p>
      {hint ? <p className="mt-1 text-sm text-slate-500">{hint}</p> : null}
    </div>
  );
}

export function ProgressBar({ percent, label }: { percent: number | null; label: string }) {
  const pct = percent === null ? 0 : Math.min(100, Math.max(0, percent));
  const over = percent !== null && percent >= 100;
  return (
    <div>
      <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800" role="progressbar"
        aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
        <div className={`h-full rounded-full ${over ? "bg-red-500" : pct >= 80 ? "bg-amber-500" : "bg-emerald-500"}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/** Accessible bar chart (SVG) with a data table for screen readers / audit. */
export function BarChart({ title, data }: { title: string; data: { label: string; value: number; display: string }[] }) {
  const max = Math.max(1, ...data.map((d) => Math.abs(d.value)));
  return (
    <figure>
      <figcaption className="mb-2 text-sm font-semibold">{title}</figcaption>
      {data.length === 0 ? <EmptyState title="No data for this period" /> : (
        <>
          <svg viewBox={`0 0 320 ${Math.max(40, data.length * 34)}`} className="w-full" role="img"
            aria-label={`${title}: ${data.map((d) => `${d.label} ${d.display}`).join(", ")}`}>
            {data.map((d, i) => (
              <g key={d.label}>
                <text x="0" y={i * 34 + 14} fontSize="11" fill="currentColor">{d.label.slice(0, 16)}</text>
                <rect x="110" y={i * 34 + 4} height="14" rx="4"
                  width={Math.max(2, (Math.abs(d.value) / max) * 140)}
                  fill={d.value < 0 ? "#EF4444" : "#10B981"} />
                <text x="256" y={i * 34 + 14} fontSize="11" fill="currentColor">{d.display}</text>
              </g>
            ))}
          </svg>
          <details className="mt-1 text-xs text-slate-500">
            <summary className="cursor-pointer">Data table</summary>
            <table className="mt-1 w-full"><tbody>
              {data.map((d) => <tr key={d.label}><td>{d.label}</td><td className="text-right">{d.display}</td></tr>)}
            </tbody></table>
          </details>
        </>
      )}
    </figure>
  );
}

/**
 * Privacy-conscious structured error logging (Directive 007B.1 Phase 5).
 * Logs only an error code/class and a redacted message: emails, UUIDs,
 * long digit runs and token-like strings are stripped so financial data,
 * invitation tokens and credentials never reach console/log sinks.
 * No external telemetry is sent.
 */
export function redactForLog(text: string): string {
  return text
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/g, "[email]")
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "[id]")
    .replace(/\b[0-9a-f]{32,}\b/gi, "[token]")
    .replace(/\d{6,}/g, "[number]")
    .slice(0, 300);
}
export function logError(scope: string, err: unknown): void {
  const message = err instanceof Error ? err.message : "unknown error";
  const code = (err as { code?: string } | null)?.code;
  console.error(JSON.stringify({
    level: "error", scope, code: code ?? null,
    message: redactForLog(message), at: new Date().toISOString(),
  }));
}
