// ORBIS offline shell only (Decision 06.12 review; Directive 015C / ORB-089/090).
// Online-first. NEVER caches authenticated/financial data or API responses:
// - Precache: static shell assets only (no user data in them).
// - Navigations: network-first, response never stored; offline fallback is
//   the precached static shell HTML only.
// - /_next/static/* (content-hashed, immutable build assets, code only):
//   cache-first so the precached shell can actually boot offline.
// - Any request with an Authorization header, any non-GET, any cross-origin
//   request, and any /api, /auth or Supabase path bypasses the worker
//   entirely (network only, nothing stored). No offline writes are queued.
// Bump CACHE on any shell change: activate deletes every older cache, and
// /sw.js is served no-cache (next.config headers) so updates are seen.
const CACHE = "orbis-shell-v4";
const SHELL = [
  "/",
  "/manifest.webmanifest",
  "/favicon.ico",
  "/icon.svg",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-maskable-512.png",
  "/apple-touch-icon.png",
];
self.addEventListener("install", (e) => {
  e.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((ks) =>
        Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});
// Lets a future update prompt activate a waiting worker on user consent.
self.addEventListener("message", (e) => {
  if (e.data && e.data.type === "SKIP_WAITING") self.skipWaiting();
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  if (e.request.headers.has("authorization")) return;
  if (url.origin !== self.location.origin) return; // Supabase/API hosts: network only
  if (
    url.pathname.startsWith("/api") ||
    url.pathname.startsWith("/auth") ||
    url.pathname.includes("supabase")
  )
    return;
  if (url.pathname.startsWith("/_next/static/")) {
    // Immutable hashed assets: cache-first, populate on first fetch.
    e.respondWith(
      caches.match(e.request).then(
        (hit) =>
          hit ||
          fetch(e.request).then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(CACHE).then((c) => c.put(e.request, copy));
            }
            return res;
          })
      )
    );
    return;
  }
  if (e.request.mode === "navigate") {
    // Network-first (returning users always get fresh HTML online);
    // offline fallback is the precached static shell only.
    e.respondWith(
      fetch(e.request).catch(() =>
        caches
          .match("/")
          .then(
            (shell) =>
              shell ||
              new Response("Offline — reconnect to load ORBIS.", {
                status: 503,
                headers: { "Content-Type": "text/plain; charset=utf-8" },
              })
          )
      )
    );
  }
});
