import type { Config } from "tailwindcss";
export default {
  darkMode: "class",
  content: ["./src/**/*.{ts,tsx}", "../../packages/ui/src/**/*.tsx"],
  theme: { extend: { colors: { midnight: "#0F172A", emerald2: "#10B981", snow: "#F8FAFC", slate2: "#64748B", blue2: "#2563EB", coffee: "#B45309" },
    fontFamily: { sans: ["Inter","Plus Jakarta Sans","system-ui","sans-serif"] } } },
  plugins: [],
} satisfies Config;
