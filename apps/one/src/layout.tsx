import type { Metadata, Viewport } from "next";
import "./globals.css";
import "../../../../packages/ui/observatory.css";
import { IS_DEMO_MODE, IS_INDEXABLE, SITE_ORIGIN } from "@/lib/seo";

const APP_NAME = "Orbis One";
const TITLE = "Orbis One — Unified Financial Ecosystem | ORBIS";
const DESCRIPTION = IS_DEMO_MODE
  ? "Orbis One brings personal and business finance into one consolidated view, with owner transfers eliminated — never counted as income. Public demo with fictional data."
  : "Orbis One brings personal and business finance into one consolidated view, with owner transfers eliminated — never counted as income. Balances are user-recorded, not live bank balances.";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_ORIGIN),
  title: { default: TITLE, template: `%s | ${APP_NAME}` },
  description: DESCRIPTION,
  applicationName: APP_NAME,
  keywords: ["personal and business finance", "consolidated finance", "owner transfers", "reconciliation", "ORBIS", "Orbis One"],
  authors: [{ name: "Suhail PM" }],
  creator: "ORBIS",
  publisher: "ORBIS",
  category: "finance",
  referrer: "strict-origin-when-cross-origin",
  formatDetection: { telephone: false, email: false, address: false },
  alternates: { canonical: "/" },
  robots: IS_INDEXABLE
    ? {
        index: true,
        follow: true,
        googleBot: {
          index: true,
          follow: true,
          "max-image-preview": "large",
          "max-snippet": -1,
          "max-video-preview": -1,
        },
      }
    : {
        index: false,
        follow: false,
        nocache: true,
        googleBot: { index: false, follow: false },
      },
  manifest: "/manifest.webmanifest",
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "any" },
      { url: "/icon.svg", type: "image/svg+xml" },
      { url: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    shortcut: ["/favicon.ico"],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
  appleWebApp: { capable: true, title: APP_NAME, statusBarStyle: "black-translucent" },
  openGraph: {
    type: "website",
    locale: "en_IN",
    siteName: APP_NAME,
    title: TITLE,
    description: DESCRIPTION,
    url: "/",
    images: [
      {
        url: "/og-image.png",
        width: 1200,
        height: 630,
        alt: "Orbis One consolidated overview in the public demo, showing fictional seed data",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: TITLE,
    description: DESCRIPTION,
    images: [{ url: "/og-image.png", alt: "Orbis One consolidated overview in the public demo, showing fictional seed data" }],
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  colorScheme: "light dark",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#F7F4EE" },
    { media: "(prefers-color-scheme: dark)", color: "#0C1A24" },
  ],
};

/** Honest structured data for the public demo only: no price, rating,
 *  review or customer claims. Omitted on auth/workspace deployments. */
const structuredData = {
  "@context": "https://schema.org",
  "@type": "WebApplication",
  name: APP_NAME,
  url: `${SITE_ORIGIN}/`,
  description: DESCRIPTION,
  applicationCategory: "FinanceApplication",
  operatingSystem: "Web",
  image: `${SITE_ORIGIN}/og-image.png`,
  author: { "@type": "Person", name: "Suhail PM" },
};

const themeInit =
  "try{var t=localStorage.getItem('orbis-theme');if(t==='dark'||(!t&&matchMedia('(prefers-color-scheme: dark)').matches))document.documentElement.classList.add('dark')}catch(e){}";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInit }} />
        {IS_INDEXABLE && (
          <script
            type="application/ld+json"
            dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData) }}
          />
        )}
      </head>
      <body data-app="one" className="antialiased">
        {children}
      </body>
    </html>
  );
}
