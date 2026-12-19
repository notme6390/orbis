import type { Metadata } from "next";
import "./globals.css";
export const metadata: Metadata = { title: "Orbis POS — ORBIS", description: "Smart Business Management — ORBIS. Your Financial Universe.", manifest: "/manifest.webmanifest" };
const themeInit = "try{var t=localStorage.getItem('orbis-theme');if(t==='dark'||(!t&&matchMedia('(prefers-color-scheme: dark)').matches))document.documentElement.classList.add('dark')}catch(e){}";
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (<html lang="en" suppressHydrationWarning><head><script dangerouslySetInnerHTML={{ __html: themeInit }} /></head><body data-app="pos" className="antialiased">{children}</body></html>);
}
