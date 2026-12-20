import type { Metadata, Viewport } from "next";
import "./globals.css";
export const metadata: Metadata = { title: "Orbis Money — ORBIS", description: "Intelligent Personal Finance — ORBIS. Your Financial Universe.", manifest: "/manifest.webmanifest", icons: { icon: [{ url: "/icon-192.png", sizes: "192x192", type: "image/png" }, { url: "/icon.svg", type: "image/svg+xml" }], apple: [{ url: "/icon-192.png", sizes: "192x192", type: "image/png" }] }, appleWebApp: { capable: true, statusBarStyle: "black-translucent" } };
const themeInit = "try{var t=localStorage.getItem('orbis-theme');if(t==='dark'||(!t&&matchMedia('(prefers-color-scheme: dark)').matches))document.documentElement.classList.add('dark')}catch(e){}";
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (<html lang="en" suppressHydrationWarning><head><script dangerouslySetInnerHTML={{ __html: themeInit }} /></head><body data-app="money" className="antialiased">{children}</body></html>);
}

export const viewport: Viewport = { width: "device-width", initialScale: 1, viewportFit: "cover", themeColor: [{ media: "(prefers-color-scheme: light)", color: "#F7F4EE" }, { media: "(prefers-color-scheme: dark)", color: "#0C1A24" }] };
