import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { closeDatabasePool, getPool, shouldUseTls } from "./pool.js";
import { getConfig } from "../config.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const MIGRATION_FILE_PATH = path.resolve(__dirname, "migrations/001_init.sql");

export async function runMigrations(migrationPath: string = MIGRATION_FILE_PATH): Promise<void> {
  const config = getConfig();
  const sql = await readFile(migrationPath, "utf8");
  const pool = getPool();

  await pool.query(sql);
  console.log(
    JSON.stringify(
      {
        event: "db_migration_complete",
        file: path.basename(migrationPath),
        tlsEnabled: shouldUseTls(config.DATABASE_URL),
      },
      null,
      2,
    ),
  );
}

const isDirectExecution =
  process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isDirectExecution) {
  runMigrations()
    .catch((err) => {
      console.error("[db:migrate] Migration failed:", err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await closeDatabasePool();
    });
}
