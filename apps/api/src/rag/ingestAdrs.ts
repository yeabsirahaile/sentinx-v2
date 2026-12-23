import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { closeDatabasePool, getPool, toPgVectorLiteral } from "../db/pool.js";
import { chunkAdrMarkdown } from "./chunker.js";
import { embedText } from "./embedder.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_ADR_DIR = path.resolve(__dirname, "../../../../docs/adr");

export interface IngestAdrsOptions {
  adrDir?: string;
  forceReindex?: boolean;
}

export interface IngestAdrsSummary {
  filesProcessed: number;
  inserted: number;
  updated: number;
  skipped: number;
  deleted: number;
  totalChunks: number;
}

interface ExistingChunkRow {
  chunk_index: number;
  content_hash: string;
}

export async function ingestAdrs(options: IngestAdrsOptions = {}): Promise<IngestAdrsSummary> {
  const adrDir = options.adrDir ?? DEFAULT_ADR_DIR;
  const forceReindex = options.forceReindex ?? false;
  const pool = getPool();

  const entries = (await readdir(adrDir))
    .filter((name) => name.toLowerCase().endsWith(".md"))
    .sort((a, b) => a.localeCompare(b));

  const summary: IngestAdrsSummary = {
    filesProcessed: 0,
    inserted: 0,
    updated: 0,
    skipped: 0,
    deleted: 0,
    totalChunks: 0,
  };

  for (const filename of entries) {
    const fullPath = path.join(adrDir, filename);
    const docPath = `docs/adr/${filename}`;
    const markdown = await readFile(fullPath, "utf8");
    const chunks = chunkAdrMarkdown(docPath, markdown);

    summary.filesProcessed += 1;
    summary.totalChunks += chunks.length;

    const existingRes = await pool.query<ExistingChunkRow>(
      `SELECT chunk_index, content_hash FROM adr_chunks WHERE doc_path = $1;`,
      [docPath],
    );
    const existingByIndex = new Map<number, string>(
      existingRes.rows.map((row) => [Number(row.chunk_index), row.content_hash]),
    );

    for (const chunk of chunks) {
      const previousHash = existingByIndex.get(chunk.chunkIndex);
      if (!forceReindex && previousHash === chunk.contentHash) {
        summary.skipped += 1;
        continue;
      }

      const embedding = await embedText(chunk.content, {
        taskType: "RETRIEVAL_DOCUMENT",
      });
      const vectorLiteral = toPgVectorLiteral(embedding);

      const upsertRes = await pool.query<{ inserted: boolean }>(
        `
        INSERT INTO adr_chunks (
          doc_path, category, chunk_index, content, content_hash, embedding, updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6::vector, NOW())
        ON CONFLICT (doc_path, chunk_index) DO UPDATE SET
          category = EXCLUDED.category,
          content = EXCLUDED.content,
          content_hash = EXCLUDED.content_hash,
          embedding = EXCLUDED.embedding,
          updated_at = NOW()
        WHERE $7::boolean OR adr_chunks.content_hash IS DISTINCT FROM EXCLUDED.content_hash
        RETURNING (xmax = 0) AS inserted;
        `,
        [
          chunk.docPath,
          chunk.category,
          chunk.chunkIndex,
          chunk.content,
          chunk.contentHash,
          vectorLiteral,
          forceReindex,
        ],
      );

      if (upsertRes.rows[0]?.inserted) {
        summary.inserted += 1;
      } else if (upsertRes.rowCount && upsertRes.rowCount > 0) {
        summary.updated += 1;
      } else {
        summary.skipped += 1;
      }
    }

    // Remove stale trailing chunks if an ADR document shrank
    const deleteRes = await pool.query(
      `DELETE FROM adr_chunks WHERE doc_path = $1 AND chunk_index >= $2;`,
      [docPath, chunks.length],
    );
    summary.deleted += deleteRes.rowCount ?? 0;
  }

  return summary;
}

const isDirectExecution =
  process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isDirectExecution) {
  const forceReindex = process.argv.includes("--force");
  ingestAdrs({ forceReindex })
    .then((summary) => {
      console.log(
        JSON.stringify(
          {
            event: "adr_ingestion_complete",
            forceReindex,
            ...summary,
          },
          null,
          2,
        ),
      );
    })
    .catch((err) => {
      console.error("[seed:adrs] Ingestion failed:", err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await closeDatabasePool();
    });
}
