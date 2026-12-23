import type { DiffFile } from "@sentinx/shared";

export interface FetchedGitHubPr {
  repo: string;
  prNumber: number;
  headSha: string;
  title: string;
  files: DiffFile[];
  rawDiff: string;
}

const REPO_PATTERN = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;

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
    if (line.startsWith("@@") || line.startsWith("+++") || line.startsWith("---")) {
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
 * GitHub's public REST API so audits work regardless of which GitHub PR tab
 * the user has open or which GitHub DOM version is rendered.
 */
export async function fetchGitHubPullRequest(
  repo: string,
  prNumber: number,
  timeoutMs = 10_000,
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

    if (!metaRes.ok || !filesRes.ok) {
      return null;
    }

    const meta = (await metaRes.json()) as GitHubPrMeta;
    const rawFiles = (await filesRes.json()) as GitHubPrFile[];

    const files: DiffFile[] = [];
    const diffBlocks: string[] = [];

    for (const f of rawFiles) {
      if (!f.filename || f.status === "removed" || !f.patch) {
        continue;
      }
      const code = extractCodeFromPatch(f.patch);
      files.push({
        path: f.filename,
        content: code,
      });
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
      files: files.slice(0, 25),
      rawDiff: diffBlocks.join("\n\n").slice(0, 60_000),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
