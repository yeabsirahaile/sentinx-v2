import { cp, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as viteBuild } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, "../dist");

async function main() {
  // 1. Build React Side Panel UI via Vite (clears dist/)
  await viteBuild({ configFile: path.resolve(__dirname, "../vite.config.ts") });

  await mkdir(distDir, { recursive: true });

  // 2. Build MV3 service worker as standalone ESM bundle
  await viteBuild({
    configFile: false,
    build: {
      outDir: distDir,
      emptyOutDir: false,
      minify: true,
      lib: {
        entry: path.resolve(__dirname, "../src/background.ts"),
        formats: ["es"],
        fileName: () => "background.js",
      },
      rollupOptions: {
        output: { inlineDynamicImports: true },
      },
    },
  });

  // 3. Build classic MV3 content script as self-contained IIFE bundle
  await viteBuild({
    configFile: false,
    build: {
      outDir: distDir,
      emptyOutDir: false,
      minify: true,
      lib: {
        entry: path.resolve(__dirname, "../src/content.ts"),
        name: "SentinXContentScript",
        formats: ["iife"],
        fileName: () => "content.js",
      },
      rollupOptions: {
        output: { inlineDynamicImports: true },
      },
    },
  });

  // 4. Copy MV3 manifest.json
  await cp(path.resolve(__dirname, "../manifest.json"), path.resolve(distDir, "manifest.json"));

  console.log("[extension] Built MV3 package into apps/extension/dist");
}

main().catch((err) => {
  console.error("[extension] Build failed:", err);
  process.exit(1);
});
