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

function isOnDiffTab(): boolean {
  return /^\/[^/]+\/[^/]+\/pull\/\d+\/(?:files|changes)(?:\/|$)/.test(window.location.pathname);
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

  const commitEl =
    document.querySelector(".commit-id") ??
    document.querySelector("a[href*='/commits/'] code");
  const rawSha = (commitEl?.textContent ?? "").trim().replace(/[^a-f0-9]/gi, "");
  const headSha = rawSha.length >= 7 ? rawSha.slice(0, 12) : `pr${parsed.prNumber}head`;

  const files: Array<{ path: string; content: string }> = [];
  const diffBlocks: string[] = [];

  const fileContainers = document.querySelectorAll(
    ".file[data-details-container-group], div[data-tagsearch-path], div[id^='diff-']",
  );
  fileContainers.forEach((container) => {
    const filePath =
      container.getAttribute("data-tagsearch-path") ??
      container.getAttribute("data-file-path") ??
      container.querySelector(".file-info a[title]")?.getAttribute("title") ??
      "";
    if (!filePath) return;

    const addedLines: string[] = [];
    const codeRows = container.querySelectorAll(
      "td.blob-code-addition .blob-code-inner, td.blob-code-context .blob-code-inner",
    );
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

function findDiffFileContainer(filePath: string): Element | null {
  const cleanPath = filePath.trim();
  const baseName = cleanPath.split("/").pop() ?? cleanPath;
  const escaped = cleanPath.replace(/"/g, '\\"');

  // 1. Legacy GitHub diff containers
  const direct =
    document.querySelector(`[data-tagsearch-path="${escaped}"]`) ??
    document.querySelector(`[data-file-path="${escaped}"]`);
  if (direct) return direct;

  const legacyFiles = Array.from(document.querySelectorAll(".file"));
  const legacyMatch = legacyFiles.find((el) => {
    const header =
      el.querySelector(".file-info a")?.getAttribute("title") ??
      el.querySelector(".file-header")?.getAttribute("data-path") ??
      el.textContent?.slice(0, 250) ??
      "";
    return header.includes(cleanPath);
  });
  if (legacyMatch) return legacyMatch;

  // 2. New GitHub React diff viewer (/pull/:num/changes)
  const reactFiles = Array.from(
    document.querySelectorAll('[id^="diff-"], [data-testid^="diff-file-"]'),
  );
  const exactReact = reactFiles.find((el) => {
    const headerText =
      el.querySelector("h3, a[href*='#diff-'], [class*='file-name']")?.textContent ?? "";
    const cleaned = headerText.replace(/\u200e/g, "").trim();
    return cleaned === cleanPath || cleaned.endsWith(cleanPath);
  });
  if (exactReact) return exactReact;

  // 3. Fallback: match by basename or sidebar file tree link
  const basenameMatch = reactFiles.find((el) =>
    (el.querySelector("h3, a")?.textContent ?? "").includes(baseName),
  );
  if (basenameMatch) return basenameMatch;

  // 4. Last fallback: GitHub file tree navigation item
  const treeLinks = Array.from(document.querySelectorAll("a[href*='#diff-']"));
  const treeMatch = treeLinks.find((a) => (a.textContent ?? "").trim().endsWith(baseName));
  if (treeMatch) {
    (treeMatch as HTMLElement).click();
    const hash = treeMatch.getAttribute("href")?.split("#")[1];
    if (hash) {
      return document.getElementById(hash) ?? treeMatch;
    }
    return treeMatch;
  }

  return null;
}

function highlightElement(el: HTMLElement): void {
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  const prevOutline = el.style.outline;
  const prevOutlineOffset = el.style.outlineOffset;
  const prevBg = el.style.backgroundColor;
  el.style.outline = "2px solid #111111";
  el.style.outlineOffset = "-1px";
  el.style.backgroundColor = "rgba(217, 119, 6, 0.14)";
  setTimeout(() => {
    el.style.outline = prevOutline;
    el.style.outlineOffset = prevOutlineOffset;
    el.style.backgroundColor = prevBg;
  }, 2600);
}

function findLineElement(container: Element, lineNumber: number, snippet: string): HTMLElement | null {
  // 1. Exact data-line-number attribute (legacy + React diff)
  const lineNode =
    container.querySelector(`[data-line-number="${lineNumber}"]`) ??
    container.querySelector(`[id$="R${lineNumber}"]`);
  if (lineNode) {
    return (lineNode.closest("tr") ?? lineNode) as HTMLElement;
  }

  // 2. Match snippet text inside the diff container (handles hunk-offset mismatches!)
  const probe = snippet
    .replace(/\*{2,}/g, "")
    .replace(/^['"`]|['"`]$/g, "")
    .trim();
  const needle = probe.length > 10 ? probe.split("=")[0]?.trim() || probe.slice(0, 24) : probe;

  if (needle.length >= 4) {
    const codeCells = Array.from(
      container.querySelectorAll("td.blob-code, .diff-text-cell, [data-testid='diff-line'], code, pre"),
    );
    const hit = codeCells.find((cell) => (cell.textContent ?? "").includes(needle));
    if (hit) {
      return (hit.closest("tr") ?? hit) as HTMLElement;
    }
  }

  // 3. Fallback: scroll to top of matched file container
  return container as HTMLElement;
}

function scrollToDiffLine(
  filePath: string,
  lineNumber: number,
  snippet = "",
): { ok: boolean; reason?: "not_on_files_tab" | "file_not_found"; matchedBy?: string } {
  if (!isOnDiffTab()) {
    return { ok: false, reason: "not_on_files_tab" };
  }

  const container = findDiffFileContainer(filePath);
  if (!container) {
    return { ok: false, reason: "file_not_found" };
  }

  const target = findLineElement(container, lineNumber, snippet);
  if (!target) {
    return { ok: false, reason: "file_not_found" };
  }

  highlightElement(target);
  return {
    ok: true,
    matchedBy: target === container ? "file" : "line_or_snippet",
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "EXTRACT_PR_CONTEXT") {
    sendResponse({ ok: true, context: extractPrContext() });
    return false;
  }
  if (message?.type === "SCROLL_TO_LINE") {
    const result = scrollToDiffLine(
      String(message.file ?? ""),
      Number(message.line ?? 1),
      String(message.snippet ?? ""),
    );
    sendResponse(result);
    return false;
  }
  return false;
});
