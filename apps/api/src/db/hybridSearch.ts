import { type RagChunk, RagChunkSchema } from "@sentinx/shared";
import { getPool, toPgVectorLiteral } from "./pool.js";

export type SearchMode = "hybrid" | "vector" | "bm25";

export const RRF_K = 60;
export const CANDIDATE_LIMIT = 20;

export interface SearchAdrsParams {
  queryText: string;
  queryEmbedding?: readonly number[];
  mode?: SearchMode;
  limit?: number;
}

export interface HybridSearchRow {
  id: string;
  doc_path: string;
  category: string;
  chunk_index: number;
  content: string;
  content_hash: string;
  vector_rank: string | number | null;
  fts_rank: string | number | null;
  vector_similarity: string | number | null;
  fts_score: string | number | null;
  rrf_score: string | number;
}

/**
 * Pure Reciprocal Rank Fusion formula:
 * 1.0 / (k + vectorRank) + 1.0 / (k + ftsRank)
 */
export function computeRrfScore(
  vectorRank: number | null,
  ftsRank: number | null,
  k: number = RRF_K,
): number {
  const vecPart = vectorRank !== null ? 1.0 / (k + vectorRank) : 0;
  const ftsPart = ftsRank !== null ? 1.0 / (k + ftsRank) : 0;
  return vecPart + ftsPart;
}

const FTS_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "not", "was", "but", "have",
  "has", "had", "will", "can", "all", "our", "out", "into", "when", "then", "also", "docs",
  "feat", "fix", "chore", "refactor", "test", "add", "update", "remove", "file", "diff",
  "const", "let", "var", "return", "export", "import", "async", "await", "function", "true", "false",
]);

/**
 * Converts free-form PR diff/title text into a safe OR-joined PostgreSQL tsquery
 * expression (e.g. "webhook | hmac | idempotency | transaction") so BM25 ranks
 * partial technical matches instead of returning 0 rows when one token is absent.
 */
export function buildFtsOrQuery(rawText: string, maxTerms = 16): string {
  const seen = new Set<string>();
  const matches = rawText.toLowerCase().match(/[a-z][a-z0-9]{2,31}/g) ?? [];
  for (const token of matches) {
    if (FTS_STOPWORDS.has(token)) {
      continue;
    }
    seen.add(token);
    if (seen.size >= maxTerms) {
      break;
    }
  }
  return Array.from(seen).join(" | ");
}

export const HYBRID_SEARCH_SQL = `
WITH vec AS (
  SELECT
    id,
    1 - (embedding <=> $1::vector) AS vector_similarity,
    ROW_NUMBER() OVER (ORDER BY embedding <=> $1::vector ASC) AS vector_rank
  FROM adr_chunks
  ORDER BY embedding <=> $1::vector ASC
  LIMIT $3
),
fts AS (
  SELECT
    id,
    ts_rank_cd(tsv, to_tsquery('english', $2)) AS fts_score,
    ROW_NUMBER() OVER (
      ORDER BY ts_rank_cd(tsv, to_tsquery('english', $2)) DESC
    ) AS fts_rank
  FROM adr_chunks
  WHERE $2 <> '' AND tsv @@ to_tsquery('english', $2)
  ORDER BY ts_rank_cd(tsv, to_tsquery('english', $2)) DESC
  LIMIT $3
)
SELECT
  c.id,
  c.doc_path,
  c.category,
  c.chunk_index,
  c.content,
  c.content_hash,
  v.vector_rank,
  f.fts_rank,
  v.vector_similarity,
  f.fts_score,
  (
    COALESCE(1.0 / (60.0 + v.vector_rank), 0.0) +
    COALESCE(1.0 / (60.0 + f.fts_rank), 0.0)
  ) AS rrf_score
FROM vec v
FULL OUTER JOIN fts f ON v.id = f.id
JOIN adr_chunks c ON c.id = COALESCE(v.id, f.id)
ORDER BY rrf_score DESC, v.vector_rank ASC NULLS LAST, f.fts_rank ASC NULLS LAST
LIMIT $4;
`;

export const VECTOR_ONLY_SEARCH_SQL = `
SELECT
  c.id,
  c.doc_path,
  c.category,
  c.chunk_index,
  c.content,
  c.content_hash,
  ROW_NUMBER() OVER (ORDER BY c.embedding <=> $1::vector ASC) AS vector_rank,
  NULL::bigint AS fts_rank,
  1 - (c.embedding <=> $1::vector) AS vector_similarity,
  NULL::real AS fts_score,
  1.0 / (60.0 + ROW_NUMBER() OVER (ORDER BY c.embedding <=> $1::vector ASC)) AS rrf_score
FROM adr_chunks c
ORDER BY c.embedding <=> $1::vector ASC
LIMIT $2;
`;

export const BM25_ONLY_SEARCH_SQL = `
SELECT
  c.id,
  c.doc_path,
  c.category,
  c.chunk_index,
  c.content,
  c.content_hash,
  NULL::bigint AS vector_rank,
  ROW_NUMBER() OVER (
    ORDER BY ts_rank_cd(c.tsv, to_tsquery('english', $1)) DESC
  ) AS fts_rank,
  NULL::double precision AS vector_similarity,
  ts_rank_cd(c.tsv, to_tsquery('english', $1)) AS fts_score,
  1.0 / (
    60.0 + ROW_NUMBER() OVER (
      ORDER BY ts_rank_cd(c.tsv, to_tsquery('english', $1)) DESC
    )
  ) AS rrf_score
FROM adr_chunks c
WHERE $1 <> '' AND c.tsv @@ to_tsquery('english', $1)
ORDER BY fts_score DESC
LIMIT $2;
`;

function toNullableNumber(value: string | number | null): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function mapSearchRowToRagChunk(row: HybridSearchRow): RagChunk {
  return RagChunkSchema.parse({
    id: row.id,
    docPath: row.doc_path,
    category: row.category,
    chunkIndex: Number(row.chunk_index),
    content: row.content,
    contentHash: row.content_hash,
    vectorRank: toNullableNumber(row.vector_rank),
    ftsRank: toNullableNumber(row.fts_rank),
    vectorSimilarity: toNullableNumber(row.vector_similarity),
    ftsScore: toNullableNumber(row.fts_score),
    rrfScore: Number(row.rrf_score),
  });
}

export async function searchAdrs(params: SearchAdrsParams): Promise<RagChunk[]> {
  const mode: SearchMode = params.mode ?? "hybrid";
  const limit = Math.max(1, Math.min(20, params.limit ?? 6));
  const ftsQuery = buildFtsOrQuery(params.queryText.trim());
  const pool = getPool();

  if (mode === "bm25") {
    if (ftsQuery.length === 0) {
      return [];
    }
    const res = await pool.query<HybridSearchRow>(BM25_ONLY_SEARCH_SQL, [ftsQuery, limit]);
    return res.rows.map(mapSearchRowToRagChunk);
  }

  if (!params.queryEmbedding) {
    throw new Error(`queryEmbedding is required for search mode '${mode}'`);
  }
  const vectorLiteral = toPgVectorLiteral(params.queryEmbedding);

  if (mode === "vector") {
    const res = await pool.query<HybridSearchRow>(VECTOR_ONLY_SEARCH_SQL, [vectorLiteral, limit]);
    return res.rows.map(mapSearchRowToRagChunk);
  }

  const res = await pool.query<HybridSearchRow>(HYBRID_SEARCH_SQL, [
    vectorLiteral,
    ftsQuery,
    CANDIDATE_LIMIT,
    limit,
  ]);
  return res.rows.map(mapSearchRowToRagChunk);
}
