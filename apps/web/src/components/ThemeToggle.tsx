"use client";

import { Moon, Sun } from "lucide-react";
import { useEffect, useState } from "react";

export function ThemeToggle() {
  const [isDark, setIsDark] = useState(false);

  useEffect(() => {
    setIsDark(document.documentElement.classList.contains("dark"));
  }, []);

  const toggle = () => {
    const next = !document.documentElement.classList.contains("dark");
    document.documentElement.classList.toggle("dark", next);
    try {
      localStorage.setItem("sentinx-theme", next ? "dark" : "light");
    } catch {
      // Ignore storage failures in restricted contexts
    }
    setIsDark(next);
  };

  return (
    <button
      type="button"
      onClick={toggle}
      aria-label="Toggle light or dark theme"
      className="inline-flex h-8 w-8 items-center justify-center rounded border border-light-border bg-light-canvas text-light-secondary-ink transition-colors hover:bg-light-surface hover:text-light-on-canvas dark:border-dark-border dark:bg-dark-canvas dark:text-dark-secondary-ink dark:hover:bg-dark-surface dark:hover:text-dark-on-canvas"
    >
      {isDark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
    </button>
  );
}
