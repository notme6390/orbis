"use client";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { OrbitLogo, logError } from "@orbis/ui";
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
  views: { id: string; label: string }[]; view: string; setView: (v: string) => void;
  userLabel: string; onSignOut?: () => void; children: React.ReactNode;
}) {
  const [dark, setDark] = useState(false);
  const [online, setOnline] = useState(true);
  const [palette, setPalette] = useState(false); const [paletteQ, setPaletteQ] = useState("");
  useEffect(() => { const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setPalette((v) => !v); }
      if (e.key === "Escape") setPalette(false); };
    document.addEventListener("keydown", onKey); return () => document.removeEventListener("keydown", onKey); }, []);
  useEffect(() => {
    const saved = localStorage.getItem("orbis-theme");
    const isDark = saved ? saved === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
    setDark(isDark); document.documentElement.classList.toggle("dark", isDark);
    const on = () => setOnline(navigator.onLine);
    on(); window.addEventListener("online", on); window.addEventListener("offline", on);
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => undefined);
    return () => { window.removeEventListener("online", on); window.removeEventListener("offline", on); };
  }, []);
  const toggleDark = () => {
    const next = !dark; setDark(next);
    document.documentElement.classList.toggle("dark", next);
    localStorage.setItem("orbis-theme", next ? "dark" : "light");
  };
  return (
    <div className="min-h-screen">
      <TestEnvironmentBanner />
      <header className="no-print sticky top-0 z-20 text-white shadow" style={{background:"var(--navy)"}}>
        <div className="mx-auto flex max-w-6xl items-center gap-3 px-4 py-3">
          <OrbitLogo size={34} accent={props.accent} />
          <div className="min-w-0 flex-1">
            <p className="font-display truncate text-lg font-semibold leading-tight">{props.appName}</p>
            <p className="truncate text-xs text-slate-300">{props.tagline}</p>
          </div>
          <button className="btn-ghost !min-h-0 hidden !border-slate-600 px-2 py-1 text-xs text-slate-200 sm:inline-flex" onClick={() => setPalette(true)} aria-label="Open navigation palette">⌘K</button>
          <span className={`chip ${SUPABASE_MODE ? "bg-blue-600" : "bg-amber-500 text-slate-900"}`}>
            {SUPABASE_MODE ? "Supabase mode" : "Demo mode"}
          </span>
          <button className="rounded-lg p-2 hover:bg-slate-800" onClick={toggleDark} aria-label="Toggle dark mode">
            {dark ? <Sun size={18} /> : <Moon size={18} />}
          </button>
          {props.onSignOut && (
            <button className="rounded-lg p-2 hover:bg-slate-800" onClick={props.onSignOut} aria-label="Sign out"><LogOut size={18} /></button>
          )}
        </div>
        <nav className="mx-auto flex max-w-6xl gap-1 overflow-x-auto px-4 pb-3" aria-label="Main">
          {props.views.map((v) => (
            <button key={v.id} onClick={() => props.setView(v.id)}
              className="whitespace-nowrap rounded-full px-3 py-2 text-sm font-medium"
              style={props.view === v.id ? { background: "var(--accent)", color: "var(--accent-ink)" } : { background: "rgba(255,255,255,.08)", color: "#E2E8F0" }}
              aria-current={props.view === v.id ? "page" : undefined}>
              {v.label}
            </button>
          ))}
        </nav>
      </header>
      {palette && (
        <div className="no-print fixed inset-0 z-50 flex items-start justify-center bg-black/50 p-3 pt-20" onClick={() => setPalette(false)}>
          <div role="dialog" aria-modal="true" aria-label="Go to view" className="panel rise w-full max-w-md p-3" onClick={(e) => e.stopPropagation()}>
            <label>Go to<input autoFocus value={paletteQ} onChange={(e) => setPaletteQ(e.target.value)} placeholder="Type a view name…" /></label>
            <div className="mt-2 grid gap-1">
              {props.views.filter((v) => v.label.toLowerCase().includes(paletteQ.toLowerCase())).map((v) => (
                <button key={v.id} className="btn-ghost justify-start" onClick={() => { props.setView(v.id); setPalette(false); setPaletteQ(""); }}>{v.label}</button>
              ))}
            </div>
          </div>
        </div>
      )}
      {!online && (
        <div className="no-print flex items-center justify-center gap-2 bg-amber-100 px-4 py-2 text-sm text-amber-900" role="status">
          <WifiOff size={16} /> You are offline. The app shell is available; new entries need a connection in Supabase mode. Demo data stays in this browser.
        </div>
      )}
      {!SUPABASE_MODE && (
        <div className="no-print bg-amber-50 px-4 py-2 text-center text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-200" role="note">
          Demo mode — fictional seed data, everything stays in this browser (localStorage). Set Supabase env vars for real accounts. Signed in as {props.userLabel}.
        </div>
      )}
      <main className="mx-auto max-w-6xl px-4 py-5 pb-24 sm:pb-8">{props.children}</main>
      <footer className="no-print mx-auto max-w-6xl px-4 pb-8 text-center text-xs text-slate-500">
        ORBIS — Your Financial Universe. Recording a payment or transfer does not move bank funds. Balances are user-recorded, not live bank balances.
      </footer>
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
    if (!SUPABASE_MODE) {
      const saved = localStorage.getItem("orbis-demo-user");
      if (saved) setUser(JSON.parse(saved));
      return;
    }
    const sb = supabaseBrowserClient(); if (!sb) return;
    sb.auth.getUser().then(({ data }) => {
      if (data.user) setUser({ id: data.user.id, email: data.user.email ?? "" });
    }).catch(() => undefined).finally(() => setChecking(false));
    const { data: sub } = sb.auth.onAuthStateChange((_e, session) => {
      setUser(session?.user ? { id: session.user.id, email: session.user.email ?? "" } : null); setChecking(false);
    });
    return () => sub.subscription.unsubscribe();
  }, []);

  if (user) return <>{props.children(user)}</>;
  if (checking) return (
    <main className="flex min-h-screen flex-col items-center justify-center px-4" style={{ background: "var(--navy)" }} role="status" aria-label="Checking session">
      <OrbitLogo size={44} /><p className="mt-3 text-sm text-slate-300">Checking session…</p>
      <div className="skeleton mt-4 h-2 w-40" aria-hidden="true" />
    </main>);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setMsg("");
    try {
      if (!SUPABASE_MODE) {
        const u = { id: "demo-user", email: demoName.trim() || "Demo User" };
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
    <main className="flex min-h-screen flex-col items-center justify-center px-4 py-10 text-white" style={{background:"var(--navy)"}}>
      <div className="mb-4 w-full max-w-sm"><TestEnvironmentBanner /></div>
      <form onSubmit={submit} className="rise w-full max-w-sm rounded-2xl border border-slate-700 bg-slate-900/80 p-6 shadow-xl">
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
            <p className="mb-3 rounded-xl bg-amber-500/15 p-3 text-sm text-amber-200">
              Demo mode: no Supabase project is configured, so this is a local profile only — not real authentication. Data stays in this browser.
            </p>
            <label className="text-slate-300">Your name (demo profile)<input value={demoName} onChange={(e) => setDemoName(e.target.value)} placeholder="e.g. Suhail" /></label>
            <button className="btn mt-5 w-full justify-center" disabled={busy}>Enter demo workspace</button>
          </>
        )}
        {msg && <p className="mt-3 text-sm text-amber-200" role="status">{msg}</p>}
        <p className="mt-4 text-xs text-slate-400">We never ask for bank passwords, OTPs, card numbers, CVVs or UPI PINs.</p>
      </form>
    </main>
  );
}

export async function signOut() {
  localStorage.removeItem("orbis-demo-user");
  const sb = supabaseBrowserClient();
  if (sb) await sb.auth.signOut();
  location.reload();
}
