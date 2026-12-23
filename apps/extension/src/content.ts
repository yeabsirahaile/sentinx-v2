export interface ExtractedPrContext {
  repo: string;
  prNumber: number;
  headSha: string;
  title: string;
  url: string;
  files: Array<{ path: string; content: string }>;
  rawDiff: string;
}

function parsePrFromLocation(): { repo: string; prNumber: number } | null {
  const match = window.location.pathname.match(/^\/([^/]+\/[^/]+)\/pull\/(\d+)/);
  if (!match?.[1] || !match[2]) {
    return null;
  }
  return {
    repo: match[1],
    prNumber: Number(match[2]),
  };
}

function extractPrContext(): ExtractedPrContext | null {
  const parsed = parsePrFromLocation();
  if (!parsed) {
    return null;
  }

  const titleEl =
    document.querySelector(".js-issue-title") ??
    document.querySelector("h1.gh-header-title bdi") ??
    document.querySelector("h1");
  const title = (titleEl?.textContent ?? `PR #${parsed.prNumber}`).trim();

  // Attempt to extract current commit SHA from DOM; fall back to deterministic URL/PR tag
  const commitEl =
    document.querySelector(".commit-id") ??
    document.querySelector("a[href*='/commits/'] code");
  const rawSha = (commitEl?.textContent ?? "").trim().replace(/[^a-f0-9]/gi, "");
  const headSha = rawSha.length >= 7 ? rawSha.slice(0, 12) : `pr${parsed.prNumber}head`;

  const files: Array<{ path: string; content: string }> = [];
  const diffBlocks: string[] = [];

  const fileContainers = document.querySelectorAll(".file[data-details-container-group], div[data-tagsearch-path]");
  fileContainers.forEach((container) => {
    const filePath =
      container.getAttribute("data-tagsearch-path") ??
      container.querySelector(".file-info a[title]")?.getAttribute("title") ??
      "";
    if (!filePath) return;

    const addedLines: string[] = [];
    const codeRows = container.querySelectorAll("td.blob-code-addition .blob-code-inner, td.blob-code-context .blob-code-inner");
    codeRows.forEach((cell) => {
      addedLines.push(cell.textContent ?? "");
    });

    if (addedLines.length > 0) {
      const content = addedLines.slice(0, 400).join("\n");
      files.push({ path: filePath, content });
      diffBlocks.push(`--- a/${filePath}\n+++ b/${filePath}\n${content}`);
    }
  });

  return {
    repo: parsed.repo,
    prNumber: parsed.prNumber,
    headSha,
    title,
    url: window.location.href,
    files: files.slice(0, 20),
    rawDiff: diffBlocks.join("\n\n").slice(0, 50_000),
  };
}

function scrollToDiffLine(filePath: string, lineNumber: number): boolean {
  const escapedPath = filePath.replace(/"/g, '\\"');
  const container =
    document.querySelector(`[data-tagsearch-path="${escapedPath}"]`) ??
    Array.from(document.querySelectorAll(".file")).find((el) =>
      (el.querySelector(".file-info a")?.getAttribute("title") ?? "").includes(filePath),
    );

  if (!container) {
    return false;
  }

  const lineAnchor =
    container.querySelector(`[data-line-number="${lineNumber}"]`) ??
    container;

  lineAnchor.scrollIntoView({ behavior: "smooth", block: "center" });

  const row = lineAnchor.closest("tr") ?? (lineAnchor as HTMLElement);
  const previousOutline = row.style.outline;
  row.style.outline = "2px solid #DC2626";
  setTimeout(() => {
    row.style.outline = previousOutline;
  }, 2400);
  return true;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "EXTRACT_PR_CONTEXT") {
    sendResponse({ ok: true, context: extractPrContext() });
    return false;
  }
  if (message?.type === "SCROLL_TO_LINE") {
    const scrolled = scrollToDiffLine(String(message.file ?? ""), Number(message.line ?? 1));
    sendResponse({ ok: scrolled });
    return false;
  }
  return false;
});
