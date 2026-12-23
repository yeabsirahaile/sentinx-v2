import { createHash } from "node:crypto";

export interface AdrChunkDraft {
  docPath: string;
  category: string;
  chunkIndex: number;
  content: string;
  contentHash: string;
}

export interface ChunkMarkdownOptions {
  maxChunkChars?: number;
}

const DEFAULT_MAX_CHUNK_CHARS = 1400;

export function computeContentHash(content: string): string {
  return createHash("sha256").update(content.trim(), "utf8").digest("hex");
}

export function extractAdrCategory(markdown: string): string {
  const match = markdown.match(/\*\*Category:\*\*\s*([a-zA-Z0-9_-]+)/i);
  if (match?.[1]) {
    return match[1].trim().toLowerCase();
  }
  return "architecture";
}

function splitOversizedSection(
  heading: string,
  body: string,
  maxChunkChars: number,
): string[] {
  const full = heading ? `${heading}\n\n${body}`.trim() : body.trim();
  if (full.length <= maxChunkChars) {
    return full.length > 0 ? [full] : [];
  }

  const paragraphs = body
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  const pieces: string[] = [];
  let buffer = heading;

  for (const para of paragraphs) {
    const candidate = buffer ? `${buffer}\n\n${para}` : para;
    if (candidate.length <= maxChunkChars) {
      buffer = candidate;
      continue;
    }

    if (buffer && buffer !== heading) {
      pieces.push(buffer.trim());
    }

    if (para.length > maxChunkChars - heading.length - 4) {
      // Split single oversized paragraph on line boundaries, then sentence boundaries if needed
      const units = para
        .split("\n")
        .flatMap((line) =>
          line.length > maxChunkChars - heading.length - 4
            ? line.split(/(?<=[.!?])\s+/)
            : [line],
        )
        .filter((u) => u.trim().length > 0);
      let unitBuf = heading;
      for (const unit of units) {
        const sep = unitBuf === heading ? "\n\n" : " ";
        const unitCand = unitBuf ? `${unitBuf}${sep}${unit}` : unit;
        if (unitCand.length <= maxChunkChars) {
          unitBuf = unitCand;
        } else {
          if (unitBuf && unitBuf !== heading) {
            pieces.push(unitBuf.trim());
          }
          unitBuf = heading ? `${heading}\n\n${unit}` : unit;
        }
      }
      buffer = unitBuf;
    } else {
      buffer = heading ? `${heading}\n\n${para}` : para;
    }
  }

  if (buffer && buffer !== heading) {
    pieces.push(buffer.trim());
  }

  return pieces;
}

/**
 * Heading-aware Markdown chunker for docs/adr/*.md.
 * Computes deterministic SHA-256 content_hash per chunk so re-indexing skips unchanged chunks.
 */
export function chunkAdrMarkdown(
  docPath: string,
  markdown: string,
  options: ChunkMarkdownOptions = {},
): AdrChunkDraft[] {
  const maxChunkChars = options.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;
  const normalizedPath = docPath.replaceAll("\\", "/").trim();
  const normalizedText = markdown.replace(/\r\n/g, "\n").trim();
  if (normalizedText.length === 0) {
    return [];
  }

  const category = extractAdrCategory(normalizedText);
  const lines = normalizedText.split("\n");

  const sections: Array<{ heading: string; bodyLines: string[] }> = [];
  let docTitle = "";
  let currentHeading = "";
  let currentBody: string[] = [];

  const flushSection = (): void => {
    const body = currentBody.join("\n").trim();
    if (body.length > 0 || (currentHeading && !currentHeading.startsWith("# "))) {
      const headingLabel =
        docTitle && currentHeading && currentHeading !== docTitle
          ? `${docTitle}\n${currentHeading}`
          : currentHeading || docTitle;
      sections.push({ heading: headingLabel, bodyLines: currentBody });
    }
    currentBody = [];
  };

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      flushSection();
      const level = headingMatch[1]?.length ?? 1;
      if (level === 1 && !docTitle) {
        docTitle = line.trim();
      }
      currentHeading = line.trim();
      continue;
    }
    currentBody.push(line);
  }
  flushSection();

  const rawChunks: string[] = [];
  for (const section of sections) {
    const body = section.bodyLines.join("\n").trim();
    if (body.length === 0) {
      continue;
    }
    rawChunks.push(...splitOversizedSection(section.heading, body, maxChunkChars));
  }

  return rawChunks.map((content, chunkIndex) => ({
    docPath: normalizedPath,
    category,
    chunkIndex,
    content,
    contentHash: computeContentHash(content),
  }));
}
