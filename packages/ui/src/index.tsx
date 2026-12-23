import React from "react";

export * from "./auth-gate";

/** ORBIS Observatory tokens (010.1). CSS vars in globals.css are runtime source. */
export const tokens = {
  midnight: "#0C1A24", emerald: "#0B7A55", snow: "#F7F4EE",
  slate: "#556158", blue: "#1D4ED8", coffee: "#9A5B13",
  paper: "#F7F4EE", surface: "#FFFDF8", border: "#E0D6C2",
} as const;
/** 010.6 rectangular geometry (mirrors CSS vars in globals.css). */
export const radius = { nav: 0, badge: 2, control: 4, dialog: 6 } as const;
export const appAccents = { money: "#0B7A55", pos: "#9A5B13", one: "#1D4ED8" } as const;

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
  return <section className={`panel rise p-4 sm:p-5 ${className}`}>{children}</section>;
}
export const Panel = Card;
export function Button(props: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary"|"ghost"|"danger"; loading?: boolean }) {
  const { variant="primary", loading, className="", children, disabled, ...rest } = props;
  const cls = variant==="primary" ? "btn" : variant==="danger" ? "btn-ghost !border-red-400 text-[var(--neg)]" : "btn-ghost";
  return <button {...rest} disabled={disabled||loading} aria-busy={loading||undefined} className={`${cls} ${className}`}>{loading ? "Working…" : children}</button>;
}
export function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string; children: React.ReactNode }) {
  return <div><label>{label}{children}</label>{hint && !error ? <p className="muted mt-1 text-xs">{hint}</p> : null}
    {error ? <p className="mt-1 text-xs font-medium text-[var(--neg)]" role="alert">{error}</p> : null}</div>;
}
/** Ledger status stamp: text + shape, never colour-only. */
export function StatusStamp({ status }: { status: string }) {
  const key = status.toLowerCase();
  const tone = /paid|sent|active|complete|received|approved/.test(key) ? "var(--pos)"
    : /refund|void|cancel|overdue|failed|rejected/.test(key) ? "var(--neg)"
    : /partial|pending|draft|held|low/.test(key) ? "var(--warn)" : "var(--text-muted)";
  return <span className="font-mono2 inline-block rounded-[2px] border px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-widest" style={{ color: tone, borderColor: tone }}>{status}</span>;
}
export function Skeleton({ label = "Loading", rows = 3 }: { label?: string; rows?: number }) {
  return <div role="status" aria-label={label} className="space-y-3 p-2">
    <div className="skeleton h-8 w-2/5" />{Array.from({length:rows}).map((_,i)=><div key={i} className="skeleton h-16 w-full" />)}
    <span className="sr-only">{label}…</span></div>;
}
/** Shared success/error banner (010.23): one markup/role contract all apps. */
export function NoticeBanner({ kind, children }: { kind: "error" | "notice"; children: React.ReactNode }) {
  return kind === "error"
    ? <p className="mb-4 rounded-[4px] border border-red-300 bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950 dark:text-red-200" role="alert">{children}</p>
    : <p className="mb-4 rounded-[4px] border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-700 dark:bg-emerald-950 dark:text-emerald-200" role="status">{children}</p>;
}
export function ErrorState({ title, hint, onRetry }: { title: string; hint?: string; onRetry?: () => void }) {
  return <div role="alert" className="panel p-6 text-center" style={{borderColor:"var(--neg)"}}>
    <p className="font-semibold text-[var(--neg)]">{title}</p>{hint ? <p className="muted mt-1 text-sm">{hint}</p> : null}
    {onRetry ? <button className="btn-ghost mt-3" onClick={onRetry}>Retry</button> : null}</div>;
}
/** Indian-grouped money text; N/A is never rendered as ₹0. */
export function formatINR(paise: number | null | undefined): string {
  if (paise === null || paise === undefined || !Number.isFinite(paise)) return "N/A";
  const sign = paise < 0 ? "−" : ""; const abs = Math.abs(Math.round(paise));
  const rupees = Math.floor(abs/100), rem = abs % 100;
  return `${sign}₹${rupees.toLocaleString("en-IN")}${rem ? "."+String(rem).padStart(2,"0") : ""}`;
}
export function MoneyText({ paise, signed=false, className="" }: { paise: number|null|undefined; signed?: boolean; className?: string }) {
  if (paise===null||paise===undefined) return <span className={`muted italic ${className}`} title="Not available — incomplete cost data">N/A</span>;
  const tone = signed ? (paise>0 ? "text-[var(--pos)]" : paise<0 ? "text-[var(--neg)]" : "") : "";
  const arrow = signed && paise!==0 ? (paise>0 ? "▲ " : "▼ ") : "";
  return <span className={`tnum ${tone} ${className}`}>{arrow}{formatINR(paise)}</span>;
}
/** Stage 6: session-verification failure message; anonymous is silent. */
export function sessionFailureMessage(errorName: string | null | undefined): string | null {
  if (!errorName || errorName === "AuthSessionMissingError") return null;
  return "Session could not be verified (expired or network failure). Sign in again.";
}
/** Stage 6: focus-trap wrap index for Tab/Shift+Tab inside a dialog. */
export function nextFocusIndex(count: number, current: number, shift: boolean): number {
  if (count <= 0) return -1;
  if (current < 0) return shift ? count - 1 : 0;
  return (current + (shift ? -1 : 1) + count) % count;
}
/**
 * Accessible name for responsive nav (016.2, axe label-content-name-mismatch):
 * the visible mobile label must be contained in the accessible name.
 * "Ledger" + "Transactions" -> "Ledger — Transactions"; labels already
 * containing the mobile label ("Orders" in "Orders & Invoices") stay as-is.
 */
export function navAccessibleName(label: string, mobileLabel?: string): string {
  if (!mobileLabel || label.toLowerCase().includes(mobileLabel.toLowerCase())) return label;
  return `${mobileLabel} — ${label}`;
}

/** Accessible dialog: Esc closes, Tab trapped, focus moves in and returns. */
export function Dialog({ open, title, onClose, children }: { open: boolean; title: string; onClose: () => void; children: React.ReactNode }) {
  const ref = React.useRef<HTMLDivElement>(null);
  const titleId = React.useId();
  React.useEffect(() => {
    if (!open) return; const prev = document.activeElement as HTMLElement|null;
    ref.current?.querySelector<HTMLElement>("button,input,select,textarea,[tabindex]")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "Tab" && ref.current) {
        const els = Array.from(ref.current.querySelectorAll<HTMLElement>("button:not(:disabled),input,select,textarea,a[href],[tabindex]:not([tabindex='-1'])")).filter((el) => el.offsetParent !== null);
        const idx = els.indexOf(document.activeElement as HTMLElement);
        if (idx === -1 || (e.shiftKey && idx === 0) || (!e.shiftKey && idx === els.length - 1)) {
          e.preventDefault(); els[nextFocusIndex(els.length, idx, e.shiftKey)]?.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("keydown", onKey); prev?.focus?.(); };
  }, [open, onClose]);
  if (!open) return null;
  return <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-3 sm:items-center" onClick={onClose}>
    <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} className="panel rise max-h-[90dvh] w-full max-w-lg overflow-auto p-5" style={{borderRadius:"var(--r-dialog)"}} onClick={(e)=>e.stopPropagation()}>
      <div className="mb-3 flex items-center justify-between"><h2 id={titleId} className="font-display text-xl font-semibold">{title}</h2>
      <button className="btn-ghost" onClick={onClose} aria-label="Close dialog">✕</button></div>{children}</div></div>;
}

export function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "pos" | "neg" }) {
  return (
    <Card className="accent-top">
      <p className="muted text-[11px] font-semibold uppercase tracking-widest">{label}</p>
      <p className={`font-display tnum mt-1 whitespace-nowrap text-[clamp(20px,6vw,28px)] font-semibold leading-tight ${tone === "pos" ? "text-[var(--pos)]" : tone === "neg" ? "text-[var(--neg)]" : ""}`}>{tone==="pos"?"▲ ":tone==="neg"?"▼ ":""}{value}</p>
      {sub ? <p className="muted mt-1 text-xs">{sub}</p> : null}
    </Card>
  );
}

export function EmptyState({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="p-6 text-center" style={{border:"1px dashed var(--border)",borderRadius:"var(--radius)"}}>
      <p className="font-display text-lg font-semibold">{title}</p>
      {hint ? <p className="muted mt-1 text-sm">{hint}</p> : null}
    </div>
  );
}

export function ProgressBar({ percent, label }: { percent: number | null; label: string }) {
  const pct = percent === null ? 0 : Math.min(100, Math.max(0, percent));
  const over = percent !== null && percent >= 100;
  return (
    <div>
      <div className="h-2 w-full overflow-hidden rounded-[2px] bg-[var(--surface-2)]" role="progressbar"
        aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
        <div className={`h-full rounded-[2px] ${over ? "bg-[var(--neg)]" : pct >= 80 ? "bg-[var(--warn)]" : "bg-[var(--accent)]"}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/** Accessible bar chart (SVG) with a data table for screen readers / audit. */
export function BarChart({ title, data }: { title: string; data: { label: string; value: number; display: string }[] }) {
  const max = Math.max(1, ...data.map((d) => Math.abs(d.value)));
  // 010.8: negative values diverge from a zero axis (never drawn as
  // positive-length bars from the left); positive-only charts get a track.
  const diverging = data.some((d) => d.value < 0);
  const axisX = diverging ? 168 : 100, half = diverging ? 56 : 92;
  return (
    <figure>
      <figcaption className="mb-2 text-sm font-semibold">{title}</figcaption>
      {data.length === 0 ? <EmptyState title="No data for this period" /> : (
        <>
          <svg viewBox={`0 0 320 ${Math.max(40, data.length * 34)}`} className="w-full" role="img"
            aria-label={`${title}: ${data.map((d) => `${d.label} ${d.display}`).join(", ")}`}>
            {diverging && <line x1={axisX} y1="0" x2={axisX} y2={data.length * 34} stroke="var(--border)" strokeWidth="1" />}
            {data.map((d, i) => { const w = Math.max(2, (Math.abs(d.value) / max) * half); return (
              <g key={d.label}>
                <text x="0" y={i * 34 + 14} fontSize="11" fill="currentColor">{d.label.slice(0, 16)}</text>
                {!diverging && <rect x={axisX} y={i * 34 + 4} height="14" rx="2" width={half} fill="var(--surface-2)" />}
                <rect x={d.value < 0 ? axisX - w : axisX} y={i * 34 + 4} height="14" rx="2"
                  width={w}
                  fill={d.value < 0 ? "var(--neg)" : "var(--accent)"} />
                <text x="318" y={i * 34 + 14} textAnchor="end" fontSize="11" fontWeight="600" fill="currentColor">{d.display}</text>
              </g> ); })}
          </svg>
          <details className="muted mt-1 text-xs">
            <summary className="flex min-h-[44px] cursor-pointer items-center">Data table</summary>
            <div className="table-scroll overflow-x-auto" tabIndex={0} role="region" aria-label={`${title} data table, scrollable`}><table className="mt-1 w-full"><tbody>
              {data.map((d) => <tr key={d.label}><td>{d.label}</td><td className="text-right">{d.display}</td></tr>)}
            </tbody></table></div>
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
