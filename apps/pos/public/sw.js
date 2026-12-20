// ORBIS offline shell only (Decision 06.12 review).
// NEVER caches authenticated/financial data or API responses:
// - Only the static shell assets below are precached (no user data in them).
// - Fetch handler intercepts navigations only, network-first, and never
//   stores the response; the cached "/" is the static app shell HTML.
// - Any request with an Authorization header, any non-GET, any cross-origin
//   request, and any /api, /auth or Supabase path bypasses the worker
//   entirely (network only, nothing stored).
const CACHE = "orbis-shell-v3";
const SHELL = ["/", "/manifest.webmanifest", "/icon.svg", "/icon-192.png", "/icon-512.png", "/icon-maskable-512.png"];
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  if (e.request.headers.has("authorization")) return;
  if (url.origin !== self.location.origin) return; // Supabase/API hosts: network only
  if (url.pathname.startsWith("/api") || url.pathname.startsWith("/auth")
      || url.pathname.includes("supabase")) return;
  if (e.request.mode === "navigate") {
    // Network-first; offline fallback is the precached static shell only.
    // The navigation response itself is never written to cache.
    e.respondWith(fetch(e.request).catch(() => caches.match("/")));
  }
});
