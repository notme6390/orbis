/** @type {import("next").NextConfig} */
export default {
  transpilePackages: ["@orbis/money", "@orbis/personal", "@orbis/business", "@orbis/ui", "@orbis/db"],
  async headers() {
    return [
      {
        // The service worker script itself must never be served stale,
        // or returning users would not pick up shell/cache updates.
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
      {
        source: "/manifest.webmanifest",
        headers: [{ key: "Cache-Control", value: "public, max-age=3600" }],
      },
    ];
  },
};
