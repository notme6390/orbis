import type { Metadata } from "next";
import "./globals.css";
export const metadata: Metadata = { title: "Orbis Money — ORBIS", description: "Intelligent Personal Finance — ORBIS. Your Financial Universe.", manifest: "/manifest.webmanifest" };
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (<html lang="en"><body className="bg-snow text-slate-900 antialiased dark:bg-midnight dark:text-slate-50">{children}</body></html>);
}
