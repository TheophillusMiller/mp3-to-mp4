import type { Config } from "tailwindcss";

const config: Config = {
  content: [
    "./pages/**/*.{js,ts,jsx,tsx,mdx}",
    "./components/**/*.{js,ts,jsx,tsx,mdx}",
    "./app/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      fontFamily: {
        sans: ["var(--font-geist-sans)", "system-ui", "sans-serif"],
      },
      colors: {
        ink: {
          50: "#f4f6f8",
          100: "#e8ecf0",
          200: "#cfd8e0",
          700: "#2a3540",
          800: "#1a232c",
          900: "#0f151a",
          950: "#080c10",
        },
        accent: {
          DEFAULT: "#1fa97a",
          soft: "#d8f5ea",
          deep: "#147a58",
        },
      },
      boxShadow: {
        tap: "0 1px 0 rgba(15,21,26,0.06), 0 8px 24px rgba(15,21,26,0.08)",
      },
    },
  },
  plugins: [],
};

export default config;
