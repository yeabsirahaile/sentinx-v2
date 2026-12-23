import type { Config } from "tailwindcss";

const config: Config = {
  darkMode: "class",
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        success: "#16A34A",
        warning: "#D97706",
        error: "#DC2626",
        "light-canvas": "#FFFFFF",
        "light-on-canvas": "#111111",
        "light-surface": "#FAFAFA",
        "light-on-surface": "#111111",
        "light-primary": "#111111",
        "light-on-primary": "#FFFFFF",
        "light-secondary-ink": "#525252",
        "light-border": "#E5E5E5",
        "light-success-container": "#F0FDF4",
        "light-on-success-container": "#14532D",
        "light-warning-container": "#FFFBEB",
        "light-on-warning-container": "#78350F",
        "light-error-container": "#FEF2F2",
        "light-on-error-container": "#7F1D1D",
        "dark-canvas": "#0A0A0A",
        "dark-on-canvas": "#F5F5F5",
        "dark-surface": "#121212",
        "dark-on-surface": "#F5F5F5",
        "dark-primary": "#F5F5F5",
        "dark-on-primary": "#0A0A0A",
        "dark-secondary-ink": "#A3A3A3",
        "dark-border": "#262626",
        "dark-success-container": "#052E16",
        "dark-on-success-container": "#86EFAC",
        "dark-warning-container": "#451A03",
        "dark-on-warning-container": "#FCD34D",
        "dark-error-container": "#450A0A",
        "dark-on-error-container": "#FCA5A5",
      },
      borderRadius: {
        sm: "4px",
        DEFAULT: "6px",
        md: "6px",
        lg: "8px",
        full: "9999px",
      },
      spacing: {
        "nav-height": "56px",
      },
      fontFamily: {
        sans: ["var(--font-inter)", "Inter", "ui-sans-serif", "system-ui", "sans-serif"],
        mono: ["var(--font-source-code-pro)", "Source Code Pro", "ui-monospace", "monospace"],
      },
    },
  },
  plugins: [],
};

export default config;
