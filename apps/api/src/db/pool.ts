import pg from "pg";
import { EMBEDDING_DIMENSION, getConfig } from "../config.js";

const { Pool } = pg;

let poolInstance: pg.Pool | null = null;

export function shouldUseTls(connectionString: string): boolean {
  return /neon\.tech|sslmode=require/i.test(connectionString);
}

export function getPool(): pg.Pool {
  if (!poolInstance) {
    const config = getConfig();
    poolInstance = new Pool({
      connectionString: config.DATABASE_URL,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      ...(shouldUseTls(config.DATABASE_URL)
        ? { ssl: { rejectUnauthorized: false } }
        : {}),
    });
  }
  return poolInstance;
}

export function toPgVectorLiteral(values: readonly number[]): string {
  if (values.length !== EMBEDDING_DIMENSION) {
    throw new Error(
      `Expected ${EMBEDDING_DIMENSION}-dimension embedding vector, received ${values.length}`,
    );
  }
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (v === undefined || !Number.isFinite(v)) {
      throw new Error(`Invalid non-finite embedding value at index ${i}`);
    }
  }
  return `[${values.join(",")}]`;
}

export interface DatabaseHealth {
  ok: boolean;
  pgvectorInstalled: boolean;
  latencyMs: number;
  error?: string;
}

export async function checkDatabaseHealth(): Promise<DatabaseHealth> {
  const startedAt = performance.now();
  try {
    const pool = getPool();
    const res = await pool.query<{ ext_present: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') AS ext_present`,
    );
    const pgvectorInstalled = Boolean(res.rows[0]?.ext_present);
    return {
      ok: pgvectorInstalled,
      pgvectorInstalled,
      latencyMs: Number((performance.now() - startedAt).toFixed(2)),
      ...(pgvectorInstalled ? {} : { error: "pgvector extension is not installed" }),
    };
  } catch (err) {
    return {
      ok: false,
      pgvectorInstalled: false,
      latencyMs: Number((performance.now() - startedAt).toFixed(2)),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function closeDatabasePool(): Promise<void> {
  if (poolInstance) {
    const pool = poolInstance;
    poolInstance = null;
    await pool.end();
  }
}
