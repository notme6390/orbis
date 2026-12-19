import type { Metadata } from "next";
import "./globals.css";
export const metadata: Metadata = { title: "Orbis Money — ORBIS", description: "Intelligent Personal Finance — ORBIS. Your Financial Universe.", manifest: "/manifest.webmanifest" };
const themeInit = "try{var t=localStorage.getItem('orbis-theme');if(t==='dark'||(!t&&matchMedia('(prefers-color-scheme: dark)').matches))document.documentElement.classList.add('dark')}catch(e){}";
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (<html lang="en" suppressHydrationWarning><head><script dangerouslySetInnerHTML={{ __html: themeInit }} /></head><body data-app="money" className="antialiased">{children}</body></html>);
}
