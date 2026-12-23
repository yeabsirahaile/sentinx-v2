import type { DiffFile } from "@sentinx/shared";

export interface FetchedGitHubPr {
  repo: string;
  prNumber: number;
  headSha: string;
  title: string;
  files: DiffFile[];
  rawDiff: string;
  fetchedFrom: "github_api" | "github_dot_diff";
}

const REPO_PATTERN = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;
const MAX_FILES = 25;
const MAX_RAW_DIFF_CHARS = 60_000;

interface GitHubPrMeta {
  title?: string;
  head?: { sha?: string };
}

interface GitHubPrFile {
  filename: string;
  status?: string;
  patch?: string;
}

/**
 * Extracts reconstructed source lines from a unified diff patch so Stage 1
 * ts-morph AST analysis can parse added/context code from GitHub's API patch.
 */
export function extractCodeFromPatch(patch: string): string {
  const lines: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    if (
      line.startsWith("@@") ||
      line.startsWith("+++") ||
      line.startsWith("---") ||
      line.startsWith("diff --git") ||
      line.startsWith("index ")
    ) {
      continue;
    }
    if (line.startsWith("-")) {
      continue;
    }
    if (line.startsWith("+") || line.startsWith(" ")) {
      lines.push(line.slice(1));
    } else {
      lines.push(line);
    }
  }
  return lines.join("\n");
}

/**
 * Splits a full `github.com/:owner/:repo/pull/:num.diff` unified diff into
 * individual file entries (used as automatic fallback when api.github.com
 * rate-limits shared cloud host IPs).
 */
export function parseDotDiff(rawDiff: string): DiffFile[] {
  const sections = rawDiff.split(/^diff --git /m).slice(1);
  const files: DiffFile[] = [];

  for (const section of sections) {
    if (files.length >= MAX_FILES) {
      break;
    }
    const firstLine = section.split(/\r?\n/, 1)[0] ?? "";
    const pathMatch = firstLine.match(/a\/(.+?)\s+b\/(.+)$/);
    const filePath = pathMatch?.[2]?.trim();
    if (!filePath || /^deleted file mode/m.test(section)) {
      continue;
    }
    const hunkStart = section.indexOf("@@");
    const patchBody = hunkStart >= 0 ? section.slice(hunkStart) : "";
    if (!patchBody) {
      continue;
    }
    files.push({
      path: filePath,
      content: extractCodeFromPatch(patchBody),
    });
  }

  return files;
}

function githubHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "sentinx-v2-auditor",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const token = process.env.GITHUB_TOKEN?.trim();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

/**
 * Fetches real PR metadata (title, exact head SHA) and changed file diffs from
 * GitHub's public REST API, falling back automatically to `.diff` if the API
 * returns 403/429 (common on Render shared outbound IPs).
 */
export async function fetchGitHubPullRequest(
  repo: string,
  prNumber: number,
  timeoutMs = 12_000,
): Promise<FetchedGitHubPr | null> {
  const cleanRepo = repo.trim();
  if (!REPO_PATTERN.test(cleanRepo) || !Number.isInteger(prNumber) || prNumber <= 0) {
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const base = `https://api.github.com/repos/${cleanRepo}/pulls/${prNumber}`;
    const [metaRes, filesRes] = await Promise.all([
      fetch(base, { headers: githubHeaders(), signal: controller.signal }),
      fetch(`${base}/files?per_page=30`, { headers: githubHeaders(), signal: controller.signal }),
    ]);

    if (metaRes.ok && filesRes.ok) {
      const meta = (await metaRes.json()) as GitHubPrMeta;
      const rawFiles = (await filesRes.json()) as GitHubPrFile[];

      const files: DiffFile[] = [];
      const diffBlocks: string[] = [];

      for (const f of rawFiles) {
        if (!f.filename || f.status === "removed" || !f.patch) {
          continue;
        }
        if (files.length < MAX_FILES) {
          files.push({
            path: f.filename,
            content: extractCodeFromPatch(f.patch),
          });
        }
        diffBlocks.push(`--- a/${f.filename}\n+++ b/${f.filename}\n${f.patch}`);
      }

      const headSha =
        meta.head?.sha && meta.head.sha.length >= 7
          ? meta.head.sha.slice(0, 12)
          : `pr${prNumber}head`;

      return {
        repo: cleanRepo,
        prNumber,
        headSha,
        title: (meta.title ?? `PR #${prNumber}`).trim(),
        files,
        rawDiff: diffBlocks.join("\n\n").slice(0, MAX_RAW_DIFF_CHARS),
        fetchedFrom: "github_api",
      };
    }

    console.warn(
      `[github] api.github.com failed for ${cleanRepo}#${prNumber} (meta=${metaRes.status}, files=${filesRes.status}); trying .diff fallback`,
    );

    const diffRes = await fetch(`https://github.com/${cleanRepo}/pull/${prNumber}.diff`, {
      headers: { "User-Agent": "sentinx-v2-auditor" },
      signal: controller.signal,
    });

    if (!diffRes.ok) {
      console.warn(`[github] .diff fallback failed for ${cleanRepo}#${prNumber} (status=${diffRes.status})`);
      return null;
    }

    const fullDiff = await diffRes.text();
    return {
      repo: cleanRepo,
      prNumber,
      headSha: `pr${prNumber}head`,
      title: `PR #${prNumber}`,
      files: parseDotDiff(fullDiff),
      rawDiff: fullDiff.slice(0, MAX_RAW_DIFF_CHARS),
      fetchedFrom: "github_dot_diff",
    };
  } catch (err) {
    console.warn(`[github] Failed to fetch ${cleanRepo}#${prNumber}:`, err instanceof Error ? err.message : err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
