import type { Config } from "tailwindcss";
export default {
  darkMode: "class",
  content: ["./src/**/*.{ts,tsx}", "../../packages/ui/src/**/*.tsx"],
  theme: { extend: {
    colors: { midnight:"#0C1A24", emerald2:"#10B981", snow:"#F7F4EE", slate2:"#64748B", blue2:"#2563EB", coffee:"#B45309",
      bg:"var(--bg)", surface:"var(--surface)", surface2:"var(--surface-2)", line:"var(--border)",
      ink:"var(--text)", muted:"var(--text-muted)", accent:"var(--accent)", pos:"var(--pos)", neg:"var(--neg)", warn:"var(--warn)", info:"var(--info)" },
    fontFamily: { sans:["Inter","Plus Jakarta Sans","system-ui","sans-serif"], display:["Newsreader","Georgia","serif"] },
    borderRadius: { panel:"14px" },
  } },
  plugins: [],
} satisfies Config;
