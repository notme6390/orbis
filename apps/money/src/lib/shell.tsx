"use client";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { OrbitLogo, logError, nextFocusIndex, sessionFailureMessage, createAuthGateController, navAccessibleName } from "@orbis/ui";
import { supabaseBrowserClient, isSupabaseConfigured } from "@orbis/db";
import { Moon, Sun, LogOut, WifiOff } from "lucide-react";

export const SUPABASE_MODE = isSupabaseConfigured();
/**
 * TEST ENVIRONMENT indicator (Directive 007A): database-connected previews
 * must be visibly labelled, including the sign-in screen. Detected via
 * NEXT_PUBLIC_ORBIS_ENVIRONMENT=test|preview, or a Vercel preview hostname
 * (any *.vercel.app host that is not a known public demo). Public demos
 * keep clear demo-mode labelling; production (own domain, env unset)
 * shows neither banner.
 */
const DEMO_HOSTS = ["orbis-money.vercel.app", "orbis-pos.vercel.app", "orbis-one-psi.vercel.app"];
export function isTestEnvironment(): boolean {
  const env = process.env.NEXT_PUBLIC_ORBIS_ENVIRONMENT;
  if (env === "test" || env === "preview") return true;
  if (env === "production" || typeof window === "undefined") return false;
  const host = window.location.hostname;
  return host.endsWith(".vercel.app") && !DEMO_HOSTS.includes(host);
}
export function TestEnvironmentBanner() {
  const [show, setShow] = useState(false);
  useEffect(() => { setShow(SUPABASE_MODE && isTestEnvironment()); }, []);
  if (!show) return null;
  return (
    <div className="no-print bg-red-600 px-4 py-1.5 text-center text-xs font-bold tracking-wide text-white" role="note">
      TEST ENVIRONMENT — fictional data only, not production
    </div>
  );
}

/**
 * Demo state persisted to localStorage with multi-tab sync (Decision 06.10):
 * a `storage` event from another tab reloads the value here, so a stale tab
 * no longer silently overwrites newer demo data (last-write-wins only within
 * the same instant; financial demo actions re-read the synced state).
 */
export function useLocalState<T>(key: string, seed: () => T): [T, React.Dispatch<React.SetStateAction<T>>, boolean] {
  const [value, setValue] = useState<T>(seed);
  const [hydrated, setHydrated] = useState(false);
  const lastRaw = useRef<string | null>(null);
  useEffect(() => {
    try {
      const raw = localStorage.getItem(key);
      if (raw) { lastRaw.current = raw; setValue(JSON.parse(raw) as T); }
    } catch { /* corrupted local data: keep seed */ }
    setHydrated(true);
    const onStorage = (e: StorageEvent) => {
      if (e.key !== key || e.newValue === null || e.newValue === lastRaw.current) return;
      try {
        lastRaw.current = e.newValue;
        setValue(JSON.parse(e.newValue) as T);
      } catch { /* corrupted write from another tab: keep current state */ }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [key]);
  useEffect(() => {
    if (!hydrated) return;
    try {
      const raw = JSON.stringify(value);
      if (raw !== lastRaw.current) {
        // Version check: if another tab wrote since our last sync, adopt its
        // value instead of clobbering it with a stale-based state.
        const stored = localStorage.getItem(key);
        if (stored !== null && lastRaw.current !== null && stored !== lastRaw.current && stored !== raw) {
          lastRaw.current = stored;
          setValue(JSON.parse(stored) as T);
          return;
        }
        lastRaw.current = raw;
        localStorage.setItem(key, raw);
      }
    } catch { /* storage full */ }
  }, [key, value, hydrated]);
  return [value, setValue, hydrated];
}

function newIdempotencyKey(prefix: string): string {
  const rand = typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36);
  return `${prefix}-${rand}`;
}

/**
 * Stable idempotency key for a financial form (Decision 06.5): the key is
 * bound to the form payload fingerprint, so retrying the same submission
 * (double-click, network retry) reuses the key and posts once, while any
 * field change mints a fresh key for the new intent.
 */
export function useFormIdempotencyKey(prefix: string, payloadFingerprint: string): string {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => newIdempotencyKey(prefix), [prefix, payloadFingerprint]);
}

/**
 * Stable keys for prompt-driven financial actions (refund/reverse/repay):
 * same scope + same payload reuses the key across retries; a changed amount
 * or reason mints a new one.
 */
export function usePromptIdempotencyKeys(): (prefix: string, scope: string, payload: string) => string {
  const cache = useRef(new Map<string, { payload: string; key: string }>());
  return (prefix, scope, payload) => {
    const cacheKey = `${prefix}:${scope}`;
    const hit = cache.current.get(cacheKey);
    if (hit && hit.payload === payload) return hit.key;
    const key = newIdempotencyKey(prefix);
    cache.current.set(cacheKey, { payload, key });
    return key;
  };
}

export function download(filename: string, content: string, type = "text/plain") {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}

export function Shell(props: {
  appName: string; tagline: string; accent?: string;
  views: { id: string; label: string; mobileLabel?: string }[]; view: string; setView: (v: string) => void;
  userLabel: string; onSignOut?: () => void; children: React.ReactNode;
  /** Stage 2 (010.5/010.6): Money uses a desktop sidebar + mobile bottom
      navigation; POS/One keep the top bar until their own stages. */
  layout?: "top" | "sidebar";
  icons?: Record<string, React.ReactNode>;
}) {
  const [dark, setDark] = useState(false);
  const [online, setOnline] = useState(true);
  const [updateReady, setUpdateReady] = useState(false);
  const [palette, setPalette] = useState(false); const [paletteQ, setPaletteQ] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);
  const paletteRef = useRef<HTMLDivElement>(null);
  const paletteInputRef = useRef<HTMLInputElement>(null);
  const paletteReturn = useRef<HTMLElement | null>(null);
  const mainRef = useRef<HTMLElement>(null);
  const prevView = useRef(props.view);
  // Stage 6: SPA view change moves focus to main (SR/keyboard context).
  // Compare values, not a first-run flag: StrictMode double-invokes effects
  // in dev, and a flag would focus main on initial load, stealing the first
  // Tab from the skip link.
  useEffect(() => {
    if (prevView.current === props.view) return;
    prevView.current = props.view;
    mainRef.current?.focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
  }, [props.view]);
  // Explicit focus on open (autoFocus alone is unreliable when the dialog
  // mounts from a click/keyboard toggle): keyboard/SR users land in "Go to".
  useEffect(() => { if (palette) paletteInputRef.current?.focus(); }, [palette]);
  const openPalette = () => { paletteReturn.current = document.activeElement as HTMLElement; setPalette(true); };
  const closePalette = () => { setPalette(false); paletteReturn.current?.focus?.(); };
  const sidebar = props.layout === "sidebar";
  useEffect(() => { const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setPalette((v) => !v); }
      if (e.key === "Escape") { setPalette(false); setMoreOpen(false); paletteReturn.current?.focus?.(); } };
    document.addEventListener("keydown", onKey); return () => document.removeEventListener("keydown", onKey); }, []);
  useEffect(() => {
    const saved = localStorage.getItem("orbis-theme");
    const isDark = saved ? saved === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
    setDark(isDark); document.documentElement.classList.toggle("dark", isDark);
    const on = () => setOnline(navigator.onLine);
    on(); window.addEventListener("online", on); window.addEventListener("offline", on);
    if ("serviceWorker" in navigator) {
      // Directive 015.1: non-disruptive update notice. Never force a
      // refresh (active sale / unsaved operation); user applies it.
      navigator.serviceWorker.register("/sw.js").then((reg) => {
        reg.addEventListener("updatefound", () => {
          const worker = reg.installing;
          worker?.addEventListener("statechange", () => {
            if (worker.state === "installed" && navigator.serviceWorker.controller) {
              setUpdateReady(true);
            }
          });
        });
      }).catch(() => undefined);
    }
    return () => { window.removeEventListener("online", on); window.removeEventListener("offline", on); };
  }, []);
  const toggleDark = () => {
    const next = !dark; setDark(next);
    document.documentElement.classList.toggle("dark", next);
    localStorage.setItem("orbis-theme", next ? "dark" : "light");
  };
  const go = (id: string) => { props.setView(id); setMoreOpen(false); };
  const currentLabel = props.views.find((v) => v.id === props.view)?.label ?? "";
  const controls = (darkBg: boolean, showModeChip = true) => (
    <>
      <button className={`btn-ghost hidden min-h-[44px] px-2 py-1 text-xs sm:inline-flex ${darkBg ? "!border-slate-600 !text-slate-200" : ""}`} onClick={openPalette} aria-label="⌘K Open navigation palette">⌘K</button>
      {showModeChip && (
        <span className={`chip shrink-0 whitespace-nowrap max-sm:hidden ${SUPABASE_MODE ? "bg-blue-600 text-white" : "bg-amber-500 text-slate-900"}`}>
          {SUPABASE_MODE ? "Supabase mode" : "Demo mode"}
        </span>
      )}
      <button className={`inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[4px] p-2 ${darkBg ? "text-white hover:bg-slate-800" : "hover:bg-[var(--surface-2)]"}`} style={darkBg ? undefined : { color: "var(--text)" }} onClick={toggleDark} aria-pressed={dark} aria-label="Toggle dark mode">
        {dark ? <Sun size={18} /> : <Moon size={18} />}
      </button>
      {props.onSignOut && (
        <button className={`inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[4px] p-2 ${darkBg ? "text-white hover:bg-slate-800" : "hover:bg-[var(--surface-2)]"}`} style={darkBg ? undefined : { color: "var(--text)" }} onClick={props.onSignOut} aria-label="Sign out"><LogOut size={18} /></button>
      )}
    </>
  );
  const navButtons = props.views.map((v, i) => {
    const active = props.view === v.id;
    const primary = i < 4;
    return (
      <button key={v.id} type="button" onClick={() => go(v.id)} aria-current={active ? "page" : undefined} aria-label={navAccessibleName(v.label, v.mobileLabel)} data-nav-label={v.label}
        className={`${sidebar && !primary && !moreOpen ? "max-lg:hidden " : ""}flex min-h-[48px] min-w-0 items-center justify-center gap-1 px-1 py-2 text-[11px] font-semibold lg:min-h-[44px] lg:justify-start lg:gap-3 lg:px-3 lg:text-sm ${sidebar ? "flex-col lg:flex-row" : "whitespace-nowrap"}`}
        style={active
          ? { background: "rgba(255,255,255,.12)", color: "#fff", boxShadow: "inset 3px 0 0 var(--accent)" }
          : { color: "#CBD5E1" }}>
        {props.icons?.[v.id] ? <span aria-hidden="true" className="inline-flex shrink-0">{props.icons[v.id]}</span> : null}
        <span className="max-w-full whitespace-nowrap text-center leading-tight [overflow-wrap:normal] lg:text-left">{v.mobileLabel ? <><span className="lg:hidden">{v.mobileLabel}</span><span className="max-lg:hidden">{v.label}</span></> : v.label}</span>
      </button>
    );
  });
  return (
    <div className="min-h-screen">
      <header className={`obs-shell no-print z-30 text-white ${sidebar
        ? "sticky top-0 lg:fixed lg:inset-y-0 lg:left-0 lg:flex lg:w-[264px] lg:flex-col"
        : "sticky top-0"}`} style={{ background: "var(--navy)", borderRadius: "var(--r-nav)" }}>
        <a href="#main-content" className="skip-link">Skip to main content</a>
        <div className={`flex items-center gap-2 px-3 py-1 sm:gap-3 sm:px-4 lg:py-3 ${sidebar ? "lg:border-b lg:border-slate-800 lg:px-5 lg:py-5" : "mx-auto max-w-6xl"}`}>
          <OrbitLogo size={34} accent={props.accent} />
          <div className="min-w-0 flex-1">
            <h1 className="font-display truncate text-base font-semibold lg:text-lg leading-tight">{props.appName}</h1>
            <p className="truncate text-xs text-slate-300 max-lg:hidden">{props.tagline}</p>
          </div>
          {!sidebar && controls(true)}
          {sidebar && <div className="flex shrink-0 items-center gap-1 lg:hidden">{controls(true, false)}</div>}
        </div>
        <nav aria-label="Main" className={sidebar
          ? `fixed inset-x-0 bottom-0 z-40 grid pb-[env(safe-area-inset-bottom)] lg:static lg:flex lg:flex-1 lg:flex-col lg:gap-1 lg:overflow-y-auto lg:px-3 lg:py-4 ${moreOpen ? "grid-cols-3 border-t-2 shadow-[0_-8px_24px_rgba(0,0,0,.35)]" : "grid-cols-5 border-t border-slate-800"} lg:border-t-0 lg:shadow-none`
          : "mx-auto flex max-w-6xl gap-1 overflow-x-auto px-4 pb-3"}
          style={{ background: "var(--navy)", borderRadius: "var(--r-nav)" }}>
          {navButtons}
          {sidebar && (
            <button type="button" onClick={() => setMoreOpen((v) => !v)} aria-expanded={moreOpen} aria-label={moreOpen ? "Close more navigation" : "More navigation"}
              className="flex min-h-[48px] flex-col items-center justify-center gap-1 px-2 py-2 text-[11px] font-semibold text-slate-300 lg:hidden">
              <span aria-hidden="true" className="text-base leading-none">{moreOpen ? "✕" : "•••"}</span>
              <span>{moreOpen ? "Close" : "More"}</span>
            </button>
          )}
        </nav>
        {sidebar && (
          <div className="mt-auto hidden border-t border-slate-800 px-5 py-4 lg:block">
            <p className="truncate text-xs text-slate-300">{props.userLabel}</p>
            <p className="mt-1 text-[11px] uppercase tracking-widest text-slate-400">ORBIS · Observatory</p>
          </div>
        )}
      </header>
      <div className={sidebar ? "lg:pl-[264px]" : ""}>
        <section aria-label="Environment and workspace status">
        <TestEnvironmentBanner />
        {sidebar && (
          <div className="no-print sticky top-0 z-20 flex-wrap items-center justify-between gap-x-2 border-b px-4 py-0 max-lg:hidden sm:px-6 lg:flex lg:py-1"
            style={{ background: "var(--bg)", borderColor: "var(--border)" }}>
            <p className="eyebrow min-w-0 flex-1 break-words leading-snug">{currentLabel}</p>
            <div className="flex shrink-0 items-center gap-2" style={{ color: "var(--text)" }}>{controls(false)}</div>
          </div>
        )}
        {palette && (
          <div className="no-print fixed inset-0 z-50 flex items-start justify-center bg-black/50 p-3 pt-[10dvh]" onClick={closePalette}>
            <div ref={paletteRef} role="dialog" aria-modal="true" aria-label="Navigation palette" className="panel rise max-h-[80dvh] w-full max-w-md overflow-auto p-3" style={{ borderRadius: "var(--r-dialog)" }} onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => { if (e.key !== "Tab" || !paletteRef.current) return;
                const els = Array.from(paletteRef.current.querySelectorAll<HTMLElement>("button:not(:disabled),input")).filter((el) => el.offsetParent !== null);
                const idx = els.indexOf(document.activeElement as HTMLElement);
                if (idx === -1 || (e.shiftKey && idx === 0) || (!e.shiftKey && idx === els.length - 1)) { e.preventDefault(); els[nextFocusIndex(els.length, idx, e.shiftKey)]?.focus(); } }}>
              <label htmlFor="palette-go-to">Go to<input id="palette-go-to" ref={paletteInputRef} value={paletteQ} onChange={(e) => setPaletteQ(e.target.value)} placeholder="Type a view name…" /></label>
              <div className="mt-2 grid gap-1">
                {props.views.filter((v) => v.label.toLowerCase().includes(paletteQ.toLowerCase())).map((v) => (
                  <button key={v.id} className="btn-ghost justify-start" onClick={() => { go(v.id); setPalette(false); setPaletteQ(""); }}>{v.label}</button>
                ))}
              </div>
            </div>
          </div>
        )}
        {updateReady && (
          <div className="no-print flex flex-wrap items-center justify-center gap-2 bg-blue-50 px-3 py-1.5 text-center text-[11px] leading-snug text-blue-900 dark:bg-blue-950 dark:text-blue-100 sm:text-xs" role="status">
            <span>An ORBIS update is ready. Finish any active sale or unsaved entry first — it will not refresh automatically.</span>
            <button type="button" className="btn-ghost !min-h-[44px]" onClick={() => window.location.reload()}>Apply update</button>
            <button type="button" className="btn-ghost !min-h-[44px]" onClick={() => setUpdateReady(false)}>Later</button>
          </div>
        )}
        {!online && (
          <div className="no-print flex items-center justify-center gap-2 bg-amber-100 px-3 py-1.5 text-center text-[11px] leading-snug text-amber-900 sm:text-xs" role="status">
            <WifiOff size={16} /> You are offline. The app shell is available; new entries need a connection in Supabase mode. Demo data stays in this browser.
          </div>
        )}
        {!SUPABASE_MODE && (
          <aside aria-label="Demo mode notice" className="no-print bg-amber-50 px-3 py-1 text-center text-[11px] leading-snug text-amber-800 dark:bg-amber-950 dark:text-amber-200 sm:text-xs" role="note">
            Demo mode — fictional seed data, everything stays in this browser (localStorage). Set Supabase env vars for real accounts. Signed in as {props.userLabel}.
          </aside>
        )}
        </section>
        <main id="main-content" ref={mainRef} tabIndex={-1} className={`mx-auto px-4 pb-[calc(7.5rem+env(safe-area-inset-bottom))] pt-3 sm:px-6 sm:pt-4 lg:py-5 lg:pb-10 ${sidebar ? "max-w-[1240px]" : "max-w-6xl sm:pb-8"}`}>{props.children}</main>
        <footer className={`no-print mx-auto px-4 pb-24 text-center text-xs text-slate-500 lg:pb-8 ${sidebar ? "max-w-[1240px]" : "max-w-6xl"}`}>
          ORBIS — Your Financial Universe. Recording a payment or transfer does not move bank funds. Balances are user-recorded, not live bank balances.
        </footer>
      </div>
    </div>
  );
}


/** Auth gate: real Supabase Auth when configured; labelled demo entry otherwise. */
export function AuthGate(props: { appName: string; children: (user: { id: string; email: string }) => React.ReactNode }) {
  const [user, setUser] = useState<{ id: string; email: string } | null>(null);
  const [mode, setMode] = useState<"login" | "register" | "reset">("login");
  const [email, setEmail] = useState(""); const [password, setPassword] = useState("");
  const [msg, setMsg] = useState(""); const [busy, setBusy] = useState(false);
  const [demoName, setDemoName] = useState("");
  const [checking, setChecking] = useState(SUPABASE_MODE);

  useEffect(() => {
    // Register the offline shell on the auth screen too (installability);
    // Shell re-registering later is a no-op. Shell-only precache, no data.
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => undefined);
    if (!SUPABASE_MODE) {
      const saved = localStorage.getItem("orbis-demo-user");
      if (saved) {
        const parsed = JSON.parse(saved);
        // Demo display name is generic: migrate profiles saved as the
        // founder's name (or the old default) to "User".
        if (["suhail", "suhail pm", "demo user"].includes(String(parsed.email ?? "").trim().toLowerCase())) {
          parsed.email = "User";
          localStorage.setItem("orbis-demo-user", JSON.stringify(parsed));
        }
        setUser(parsed);
      }
      return;
    }
    const sb = supabaseBrowserClient();
    if (!sb) { setChecking(false); return; }
    // ORB-120 (POS ORB-088/111 model, all three apps): INITIAL_SESSION
    // replays the locally stored session without server validation, so
    // it must not mount protected content before getUser() verifies the
    // token. The shared controller also discards a delayed validation
    // result if a sign-out or account change landed meanwhile, so a
    // stale async result cannot restore the previous account.
    const gate = createAuthGateController((update) => {
      setUser(update.user); setChecking(update.checking);
      if (update.message !== undefined) setMsg(update.message);
    });
    const validation = gate.beginValidation();
    const { data: sub } = sb.auth.onAuthStateChange((event, session) => {
      gate.authEvent(event, session?.user ? { id: session.user.id, email: session.user.email ?? "" } : null);
    });
    sb.auth.getUser()
      .then(({ data, error }) => gate.validationResolved(
        validation,
        data.user ? { id: data.user.id, email: data.user.email ?? "" } : null,
        sessionFailureMessage(error?.name),
      ))
      .catch(() => gate.validationFailed(validation));
    return () => { gate.dispose(); sub.subscription.unsubscribe(); };
  }, []);

  if (user) return <>{props.children(user)}</>;
  if (checking) return (
    <main className="flex min-h-screen flex-col items-center justify-center px-4" style={{ background: "var(--navy)" }} role="status" aria-label="Checking session">
      <OrbitLogo size={44} /><p className="mt-3 text-sm text-slate-300">Checking session…</p>
      <div className="skeleton mt-4 h-2 w-40" aria-hidden="true" />
      {/* Escape hatch: if session verification hangs (network), the user
          can still clear the stored session instead of being trapped. */}
      <button type="button" className="btn-ghost mt-5 !border-slate-600 !text-slate-200" onClick={() => void signOut()}>Sign out</button>
    </main>);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setMsg("");
    try {
      if (!SUPABASE_MODE) {
        const entered = demoName.trim();
        const u = { id: "demo-user", email: !entered || ["suhail", "suhail pm", "demo user"].includes(entered.toLowerCase()) ? "User" : entered };
        localStorage.setItem("orbis-demo-user", JSON.stringify(u)); setUser(u); return;
      }
      const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
      if (mode === "register") {
        const { error } = await sb.auth.signUp({ email, password });
        if (error) throw error;
        setMsg("Account created. Check your email to confirm, then sign in.");
      } else if (mode === "reset") {
        const { error } = await sb.auth.resetPasswordForEmail(email);
        if (error) throw error;
        setMsg("Password reset email sent.");
      } else {
        const { error } = await sb.auth.signInWithPassword({ email, password });
        if (error) throw error;
      }
    } catch (err) { logError("action", err); setMsg(err instanceof Error ? err.message : "Something went wrong"); }
    finally { setBusy(false); }
  };

  return (
    <main className="auth-shell flex min-h-screen flex-col items-center justify-center px-4 py-6 text-white sm:py-10" style={{background:"var(--navy)"}}>
      <div className="mb-4 w-full max-w-3xl"><TestEnvironmentBanner /></div>
      <div className="rise grid w-full max-w-3xl overflow-hidden rounded-[6px] border border-slate-700 shadow-xl md:grid-cols-[1fr_400px]">
        <section aria-label="About Orbis" className="hero-panel hidden flex-col justify-between p-8 md:flex" style={{borderRadius:0,border:0}}>
          <div className="relative z-10">
            <p className="text-[11px] font-bold uppercase tracking-[.16em] text-emerald-300">ORBIS Observatory</p>
            <p className="font-display mt-3 text-4xl font-semibold leading-tight">Your Financial<br />Universe.</p>
            <p className="mt-3 max-w-xs text-sm leading-relaxed text-slate-300">Ledger, budgets, goals and reports — recorded by you, preserved by reversal, never silently edited.</p>
          </div>
          <ul className="relative z-10 mt-10 space-y-2 border-t border-slate-700 pt-4 text-sm text-slate-300">
            <li>▲ Balances are user-recorded, not live bank balances</li>
            <li>▲ Corrections by reversal — history stays intact</li>
            <li>▲ No bank passwords, OTPs or card numbers, ever</li>
          </ul>
        </section>
      <form onSubmit={submit} className="auth-card w-full bg-slate-900/80 p-6 sm:p-7">
        <div className="mb-4 flex items-center gap-3"><OrbitLogo size={40} />
          <div><h1 className="font-display text-2xl font-semibold">{props.appName}</h1><p className="text-xs text-slate-400">ORBIS — Your Financial Universe</p></div>
        </div>
        {SUPABASE_MODE ? (
          <>
            <label className="text-slate-300">Email<input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" /></label>
            {mode !== "reset" && <label className="mt-3 text-slate-300">Password<input type="password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={mode === "register" ? "new-password" : "current-password"} /></label>}
            <button className="btn mt-5 w-full justify-center" disabled={busy}>
              {mode === "login" ? "Sign in" : mode === "register" ? "Create account" : "Send reset email"}
            </button>
            <div className="mt-4 flex justify-between text-xs text-slate-300">
              <button type="button" className="underline" onClick={() => setMode(mode === "login" ? "register" : "login")}>{mode === "login" ? "Create account" : "Sign in"}</button>
              <button type="button" className="underline" onClick={() => setMode("reset")}>Forgot password</button>
            </div>
          </>
        ) : (
          <>
            <p className="mb-3 rounded-[4px] border border-amber-500/40 bg-amber-500/15 p-3 text-sm text-amber-200">
              Demo mode: no Supabase project is configured, so this is a local profile only — not real authentication. Data stays in this browser.
            </p>
            <label className="text-slate-300">Your name (demo profile)<input value={demoName} onChange={(e) => setDemoName(e.target.value)} placeholder="e.g. User" /></label>
            <button className="btn mt-5 w-full justify-center" disabled={busy}>Enter demo workspace</button>
          </>
        )}
        {msg && <p className="mt-3 text-sm text-amber-200" role="status" aria-live="polite">{msg}</p>}
        <p className="mt-4 border-t border-slate-700 pt-3 text-xs text-slate-400">We never ask for bank passwords, OTPs, card numbers, CVVs or UPI PINs.</p>
      </form>
      </div>
    </main>
  );
}

export async function signOut() {
  localStorage.removeItem("orbis-demo-user");
  const sb = supabaseBrowserClient();
  if (sb) await sb.auth.signOut();
  location.reload();
}
