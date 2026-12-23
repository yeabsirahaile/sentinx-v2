import type { Metadata } from "next";
import { Inter, Source_Code_Pro } from "next/font/google";
import { AppHeader } from "@/components/AppHeader";
import "./globals.css";

const inter = Inter({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-inter",
});

const sourceCodePro = Source_Code_Pro({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-source-code-pro",
});

export const metadata: Metadata = {
  title: "SentinX v2 — Autonomous PR Governance & Hybrid RAG Sandbox",
  description:
    "Deterministic AST pre-filtering, PostgreSQL pgvector + BM25 RRF hybrid retrieval, structured Gemini remediation, and human-in-the-loop MCP gating.",
};

// Runs synchronously before first paint to eliminate dark-mode white-flash FOUC
const themeInitScript = `
(function() {
  try {
    var stored = localStorage.getItem('sentinx-theme');
    var prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    if (stored === 'dark' || (!stored && prefersDark)) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  } catch (e) {}
})();
`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${inter.variable} ${sourceCodePro.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body className="min-h-screen font-sans selection:bg-light-primary selection:text-light-on-primary dark:selection:bg-dark-primary dark:selection:text-dark-on-primary">
        <div className="flex min-h-screen flex-col">
          <AppHeader />
          <main className="mx-auto flex w-full max-w-[1440px] flex-1 flex-col gap-6 px-4 py-6 sm:px-6">
            {children}
          </main>
        </div>
      </body>
    </html>
  );
}
