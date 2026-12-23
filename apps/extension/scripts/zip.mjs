import { spawnSync } from "node:child_process";
import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extensionDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(extensionDir, "../..");
const extDistDir = path.join(extensionDir, "dist");
const outDir = path.join(repoRoot, "dist");
const outZip = path.join(outDir, "sentinx-chrome-extension.zip");

async function main() {
  // 1. Build MV3 extension into apps/extension/dist
  const buildRun = spawnSync(
    process.execPath,
    [path.join(__dirname, "build.mjs")],
    { cwd: extensionDir, stdio: "inherit" },
  );
  if (buildRun.status !== 0) {
    process.exit(buildRun.status ?? 1);
  }

  // 2. Prepare clean output zip path
  await mkdir(outDir, { recursive: true });
  await rm(outZip, { force: true });

  // 3. Create zip archive using native OS utility (no extra npm dependency)
  let zipResult;
  if (process.platform === "win32") {
    const escapedSrc = path.join(extDistDir, "*").replaceAll("'", "''");
    const escapedDest = outZip.replaceAll("'", "''");
    zipResult = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$ProgressPreference = 'SilentlyContinue'; Compress-Archive -Path '${escapedSrc}' -DestinationPath '${escapedDest}' -Force`,
      ],
      { stdio: "inherit" },
    );
  } else {
    zipResult = spawnSync("zip", ["-r", "-q", outZip, "."], {
      cwd: extDistDir,
      stdio: "inherit",
    });
  }

  if (zipResult.error) {
    throw zipResult.error;
  }
  if (zipResult.status !== 0) {
    process.exit(zipResult.status ?? 1);
  }

  const info = await stat(outZip);
  console.log(
    `[package:extension] Created ${path.relative(repoRoot, outZip)} (${(info.size / 1024).toFixed(1)} KB)`,
  );
}

main().catch((err) => {
  console.error("[package:extension] Failed:", err);
  process.exit(1);
});
