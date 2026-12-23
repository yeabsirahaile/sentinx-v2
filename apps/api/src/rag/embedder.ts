import { GoogleGenAI } from "@google/genai";
import { EMBEDDING_DIMENSION, getConfig } from "../config.js";

export type EmbeddingTaskType = "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY";

export interface EmbedOptions {
  taskType?: EmbeddingTaskType;
}

/**
 * L2-normalizes an embedding vector so cosine distance works accurately
 * with truncated Matryoshka embeddings (e.g., gemini-embedding-001 at 768 dims).
 */
export function l2Normalize(vector: readonly number[]): number[] {
  let sumSquares = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const v = vector[i] ?? 0;
    sumSquares += v * v;
  }
  const norm = Math.sqrt(sumSquares);
  if (norm === 0 || !Number.isFinite(norm)) {
    return vector.map(() => 0);
  }
  return vector.map((v) => v / norm);
}

let genAiClient: GoogleGenAI | null = null;
let cachedKey: string | undefined;

function getGenAiClient(): GoogleGenAI {
  const config = getConfig();
  if (!config.GEMINI_API_KEY) {
    throw new Error(
      "GEMINI_API_KEY is not configured. Set it in your .env file to generate Gemini embeddings.",
    );
  }
  if (!genAiClient || cachedKey !== config.GEMINI_API_KEY) {
    genAiClient = new GoogleGenAI({ apiKey: config.GEMINI_API_KEY });
    cachedKey = config.GEMINI_API_KEY;
  }
  return genAiClient;
}

export async function embedText(text: string, options: EmbedOptions = {}): Promise<number[]> {
  const config = getConfig();
  const ai = getGenAiClient();
  const taskType = options.taskType ?? "RETRIEVAL_QUERY";

  const response = await ai.models.embedContent({
    model: config.GEMINI_EMBEDDING_MODEL,
    contents: text,
    config: {
      outputDimensionality: EMBEDDING_DIMENSION,
      taskType,
    },
  });

  const values = response.embeddings?.[0]?.values;
  if (!values || values.length !== EMBEDDING_DIMENSION) {
    throw new Error(
      `Gemini embedding returned ${values?.length ?? 0} dimensions; expected ${EMBEDDING_DIMENSION} (model: ${config.GEMINI_EMBEDDING_MODEL}).`,
    );
  }

  return l2Normalize(values);
}

export async function embedTextsSequentially(
  texts: readonly string[],
  options: EmbedOptions = {},
): Promise<number[][]> {
  const vectors: number[][] = [];
  for (const text of texts) {
    vectors.push(await embedText(text, options));
  }
  return vectors;
}
