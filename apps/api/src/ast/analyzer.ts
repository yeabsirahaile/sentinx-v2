import { performance } from "node:perf_hooks";
import {
  type AstAuditResult,
  AstAuditResultSchema,
  type AstFinding,
  type DiffFile,
} from "@sentinx/shared";
import { Node, Project, type SourceFile, SyntaxKind, ts } from "ts-morph";

export interface AstAuditOptions {
  shortCircuitOnCritical?: boolean;
}

const SUPPORTED_SCRIPT_EXT = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/i;

const HIGH_CONFIDENCE_SECRET_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "OpenAI/Anthropic API key", regex: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/ },
  { label: "Stripe live key", regex: /\b(?:sk|rk|pk)_live_[A-Za-z0-9]{16,}\b/ },
  { label: "GitHub token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { label: "GitHub fine-grained PAT", regex: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/ },
  { label: "AWS access key ID", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "Google API key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { label: "Slack token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  {
    label: "Private key material",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/,
  },
];

const TEST_FILE_PATTERN =
  /(?:^|\/)(?:tests?|__tests__|fixtures?|__mocks__|mocks?)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$|Test\.[cm]?[jt]sx?$/i;

export function isTestFilePath(filePath: string): boolean {
  return TEST_FILE_PATTERN.test(filePath.replaceAll("\\", "/"));
}

const SENSITIVE_NAME_PATTERN =
  /(?:api[_-]?key|secret|token|password|passwd|private[_-]?key|access[_-]?key|client[_-]?secret|auth[_-]?token|webhook[_-]?secret|db[_-]?password|signing[_-]?secret)/i;

const PLACEHOLDER_VALUE_PATTERN =
  /(?:example|placeholder|changeme|your[_-]|dummy|fake|mock|test[_-]?key|todo|replace[_-]?me|\*{3,}|x{4,}|^<.*>$)/i;

const SQL_STATEMENT_PATTERN =
  /\b(?:SELECT\s+[\s\S]*?\s+FROM|INSERT\s+INTO\s+\w+|UPDATE\s+\w+\s+SET|DELETE\s+FROM\s+\w+|DROP\s+(?:TABLE|DATABASE|INDEX)|ALTER\s+TABLE)\b/i;

const SQL_CLAUSE_PATTERN = /\b(?:SELECT|INSERT|UPDATE|DELETE|WHERE|DROP|ALTER)\b/i;

const DB_QUERY_METHOD_NAMES = new Set(["query", "execute", "raw", "unsafe"]);

const GLOBAL_EVAL_OBJECTS = new Set(["globalThis", "window", "global", "self"]);

const STRING_EVAL_TIMERS = new Set(["setTimeout", "setInterval"]);

let sharedProject: Project | null = null;
let fileSequence = 0;

function getSharedProject(): Project {
  if (!sharedProject) {
    sharedProject = new Project({
      useInMemoryFileSystem: true,
      skipAddingFilesFromTsConfig: true,
      skipFileDependencyResolution: true,
      compilerOptions: {
        allowJs: true,
        jsx: ts.JsxEmit.Preserve,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        noResolve: true,
      },
    });
  }
  return sharedProject;
}

/**
 * Pre-initializes the reusable in-memory ts-morph Project so the first audit
 * avoids cold-start compiler setup overhead.
 */
export function warmupAstAnalyzer(): void {
  const project = getSharedProject();
  const warmup = project.createSourceFile("/__sentinx_warmup__.ts", "export const ok = true;\n", {
    overwrite: true,
  });
  warmup.getDescendants();
  project.removeSourceFile(warmup);
}

export function isSupportedScriptPath(filePath: string): boolean {
  return SUPPORTED_SCRIPT_EXT.test(filePath);
}

function maskSecret(value: string): string {
  if (value.includes("PRIVATE KEY")) {
    return "-----BEGIN ***REDACTED PRIVATE KEY***-----";
  }
  if (value.length <= 8) {
    return "***REDACTED***";
  }
  return `${value.slice(0, 4)}***${value.slice(-2)}`;
}

function compactSnippet(text: string, maxLength = 120): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, maxLength - 3)}...`;
}

function isModuleOrTypeStringLiteral(node: Node): boolean {
  const parent = node.getParent();
  if (!parent) {
    return false;
  }
  return (
    Node.isImportDeclaration(parent) ||
    Node.isExportDeclaration(parent) ||
    Node.isLiteralTypeNode(parent) ||
    Node.isExternalModuleReference(parent)
  );
}

function getAssignedSensitiveIdentifier(node: Node): string | null {
  const parent = node.getParent();
  if (!parent) {
    return null;
  }
  if (Node.isVariableDeclaration(parent)) {
    const name = parent.getName();
    return SENSITIVE_NAME_PATTERN.test(name) ? name : null;
  }
  if (Node.isPropertyAssignment(parent)) {
    const name = parent.getName().replace(/^['"`]|['"`]$/g, "");
    return SENSITIVE_NAME_PATTERN.test(name) ? name : null;
  }
  if (Node.isBinaryExpression(parent) && parent.getOperatorToken().getKind() === SyntaxKind.EqualsToken) {
    const leftText = parent.getLeft().getText();
    const lastSegment = leftText.split(".").pop() ?? leftText;
    return SENSITIVE_NAME_PATTERN.test(lastSegment) ? lastSegment : null;
  }
  return null;
}

function checkHardcodedSecret(
  sourceFile: SourceFile,
  filePath: string,
  node: Node,
  literalValue: string,
  addFinding: (finding: AstFinding) => void,
): void {
  if (literalValue.length < 10 || isModuleOrTypeStringLiteral(node)) {
    return;
  }

  const { line, column } = sourceFile.getLineAndColumnAtPos(node.getStart());

  for (const pattern of HIGH_CONFIDENCE_SECRET_PATTERNS) {
    if (pattern.regex.test(literalValue)) {
      addFinding({
        ruleId: "SEC-001",
        severity: "critical",
        category: "security",
        file: filePath,
        line,
        column,
        message: `Hardcoded ${pattern.label} detected in source code.`,
        snippet: maskSecret(literalValue),
        remediation:
          "Remove the hardcoded credential immediately, rotate it if exposed, and read it from environment variables or a secret manager.",
      });
      return;
    }
  }

  const sensitiveName = getAssignedSensitiveIdentifier(node);
  if (
    sensitiveName &&
    literalValue.length >= 12 &&
    !PLACEHOLDER_VALUE_PATTERN.test(literalValue) &&
    !/^https?:\/\//i.test(literalValue) &&
    !literalValue.includes(" ")
  ) {
    const inTestFile = isTestFilePath(filePath);
    addFinding({
      ruleId: "SEC-001",
      severity: inTestFile ? "low" : "critical",
      category: "security",
      file: filePath,
      line,
      column,
      message: inTestFile
        ? `Mock/literal credential assigned to '${sensitiveName}' inside test file (verify it is not a real secret).`
        : `Hardcoded secret value assigned to sensitive identifier '${sensitiveName}'.`,
      snippet: `${sensitiveName} = "${maskSecret(literalValue)}"`,
      remediation: inTestFile
        ? "Confirm this test value is synthetic and never copied from production."
        : "Move this secret into environment configuration (e.g., process.env) and never commit raw credentials to source control.",
    });
  }
}

function isCallToGlobal(expr: Node, fnName: string): boolean {
  if (Node.isIdentifier(expr)) {
    return expr.getText() === fnName;
  }
  if (Node.isPropertyAccessExpression(expr)) {
    const objName = expr.getExpression().getText();
    return GLOBAL_EVAL_OBJECTS.has(objName) && expr.getName() === fnName;
  }
  return false;
}

function flattenPlusBinaryChain(expr: Node): Node[] {
  if (Node.isBinaryExpression(expr) && expr.getOperatorToken().getKind() === SyntaxKind.PlusToken) {
    return [...flattenPlusBinaryChain(expr.getLeft()), ...flattenPlusBinaryChain(expr.getRight())];
  }
  return [expr];
}

function isStringLikeLiteral(node: Node): boolean {
  return Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node);
}

function getStringLiteralValue(node: Node): string {
  if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) {
    return node.getLiteralText();
  }
  return "";
}

function isArgumentToDbQueryCall(node: Node): boolean {
  const parent = node.getParent();
  if (!parent || !Node.isCallExpression(parent)) {
    return false;
  }
  const callee = parent.getExpression();
  if (Node.isPropertyAccessExpression(callee)) {
    return DB_QUERY_METHOD_NAMES.has(callee.getName());
  }
  if (Node.isIdentifier(callee)) {
    return DB_QUERY_METHOD_NAMES.has(callee.getText());
  }
  return false;
}

function isForEachCallback(fnNode: Node): boolean {
  const parent = fnNode.getParent();
  if (!parent || !Node.isCallExpression(parent)) {
    return false;
  }
  const callee = parent.getExpression();
  return Node.isPropertyAccessExpression(callee) && callee.getName() === "forEach";
}

function findEnclosingLoopKind(awaitNode: Node): string | null {
  let current: Node | undefined = awaitNode.getParent();

  while (current) {
    if (
      Node.isForStatement(current) ||
      Node.isForOfStatement(current) ||
      Node.isForInStatement(current) ||
      Node.isWhileStatement(current) ||
      Node.isDoStatement(current)
    ) {
      return current.getKindName();
    }

    if (
      Node.isFunctionExpression(current) ||
      Node.isArrowFunction(current)
    ) {
      if (isForEachCallback(current)) {
        return "forEach";
      }
      return null;
    }

    if (
      Node.isFunctionDeclaration(current) ||
      Node.isMethodDeclaration(current) ||
      Node.isGetAccessorDeclaration(current) ||
      Node.isSetAccessorDeclaration(current) ||
      Node.isConstructorDeclaration(current)
    ) {
      return null;
    }

    current = current.getParent();
  }

  return null;
}

function scanSourceFile(sourceFile: SourceFile, filePath: string): AstFinding[] {
  const findings: AstFinding[] = [];
  const seen = new Set<string>();

  const addFinding = (finding: AstFinding): void => {
    const key = `${finding.ruleId}:${finding.line}:${finding.column}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    findings.push(finding);
  };

  sourceFile.forEachDescendant((node) => {
    // SEC-001: Hardcoded secrets / API keys
    if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) {
      checkHardcodedSecret(sourceFile, filePath, node, node.getLiteralText(), addFinding);
      return;
    }

    // SEC-002: Dynamic code execution (eval, new Function, string setTimeout/setInterval)
    if (Node.isCallExpression(node)) {
      const callee = node.getExpression();
      if (isCallToGlobal(callee, "eval")) {
        const { line, column } = sourceFile.getLineAndColumnAtPos(node.getStart());
        addFinding({
          ruleId: "SEC-002",
          severity: "critical",
          category: "security",
          file: filePath,
          line,
          column,
          message: "Dynamic code execution via eval() is forbidden.",
          snippet: compactSnippet(node.getText()),
          remediation:
            "Replace eval() with safe parsing (JSON.parse) or an explicit dispatch table / allowlisted expression parser.",
        });
      } else if (isCallToGlobal(callee, "Function")) {
        const { line, column } = sourceFile.getLineAndColumnAtPos(node.getStart());
        addFinding({
          ruleId: "SEC-002",
          severity: "critical",
          category: "security",
          file: filePath,
          line,
          column,
          message: "Dynamic code generation via Function() is forbidden.",
          snippet: compactSnippet(node.getText()),
          remediation:
            "Avoid constructing functions from strings; use static functions or explicit strategy maps.",
        });
      } else if (Node.isIdentifier(callee) && STRING_EVAL_TIMERS.has(callee.getText())) {
        const firstArg = node.getArguments()[0];
        if (
          firstArg &&
          (Node.isStringLiteral(firstArg) ||
            Node.isNoSubstitutionTemplateLiteral(firstArg) ||
            Node.isTemplateExpression(firstArg))
        ) {
          const { line, column } = sourceFile.getLineAndColumnAtPos(node.getStart());
          addFinding({
            ruleId: "SEC-002",
            severity: "critical",
            category: "security",
            file: filePath,
            line,
            column,
            message: `${callee.getText()}() called with a string argument causes implicit eval().`,
            snippet: compactSnippet(node.getText()),
            remediation: `Pass a function callback to ${callee.getText()}() instead of a string.`,
          });
        }
      }
      return;
    }

    if (Node.isNewExpression(node)) {
      const callee = node.getExpression();
      if (isCallToGlobal(callee, "Function")) {
        const { line, column } = sourceFile.getLineAndColumnAtPos(node.getStart());
        addFinding({
          ruleId: "SEC-002",
          severity: "critical",
          category: "security",
          file: filePath,
          line,
          column,
          message: "Dynamic code generation via new Function() is forbidden.",
          snippet: compactSnippet(node.getText()),
          remediation:
            "Avoid new Function(); refactor to static functions or safe data-driven logic.",
        });
      }
      return;
    }

    // SEC-003: Raw SQL string concatenation
    if (Node.isBinaryExpression(node) && node.getOperatorToken().getKind() === SyntaxKind.PlusToken) {
      const parent = node.getParent();
      if (
        parent &&
        Node.isBinaryExpression(parent) &&
        parent.getOperatorToken().getKind() === SyntaxKind.PlusToken
      ) {
        return; // Analyze only outermost + expression to prevent duplicates
      }

      const parts = flattenPlusBinaryChain(node);
      const hasDynamicOperand = parts.some((part) => !isStringLikeLiteral(part));
      if (!hasDynamicOperand) {
        return;
      }

      const literalText = parts.map(getStringLiteralValue).join(" ");
      const looksLikeSql =
        SQL_STATEMENT_PATTERN.test(literalText) ||
        (isArgumentToDbQueryCall(node) && SQL_CLAUSE_PATTERN.test(literalText));

      if (looksLikeSql) {
        const { line, column } = sourceFile.getLineAndColumnAtPos(node.getStart());
        addFinding({
          ruleId: "SEC-003",
          severity: "critical",
          category: "security",
          file: filePath,
          line,
          column,
          message: "Raw SQL string concatenation detected; vulnerable to SQL injection.",
          snippet: compactSnippet(node.getText()),
          remediation:
            "Use parameterized queries (e.g., db.query('SELECT ... WHERE id = $1', [id])) instead of string concatenation.",
        });
      }
      return;
    }

    // SEC-003: Raw SQL untagged template literal interpolation
    if (Node.isTemplateExpression(node)) {
      const parent = node.getParent();
      if (parent && Node.isTaggedTemplateExpression(parent)) {
        return; // Tagged templates (e.g., sql`...`) support parameterization
      }

      const staticText = [
        node.getHead().getLiteralText(),
        ...node.getTemplateSpans().map((span) => span.getLiteral().getLiteralText()),
      ].join(" ");

      const looksLikeSql =
        SQL_STATEMENT_PATTERN.test(staticText) ||
        (isArgumentToDbQueryCall(node) && SQL_CLAUSE_PATTERN.test(staticText));

      if (looksLikeSql) {
        const { line, column } = sourceFile.getLineAndColumnAtPos(node.getStart());
        addFinding({
          ruleId: "SEC-003",
          severity: "critical",
          category: "security",
          file: filePath,
          line,
          column,
          message: "Interpolated SQL template literal detected; vulnerable to SQL injection.",
          snippet: compactSnippet(node.getText()),
          remediation:
            "Use parameterized positional placeholders ($1, $2, ...) with a separate values array instead of interpolating into SQL strings.",
        });
      }
      return;
    }

    // PERF-001: N+1 async await inside loop or forEach callback
    if (Node.isAwaitExpression(node)) {
      const loopKind = findEnclosingLoopKind(node);
      if (loopKind) {
        const { line, column } = sourceFile.getLineAndColumnAtPos(node.getStart());
        const isForEach = loopKind === "forEach";
        addFinding({
          ruleId: "PERF-001",
          severity: "high",
          category: "performance",
          file: filePath,
          line,
          column,
          message: isForEach
            ? "Async await inside .forEach() callback causes unawaited N+1 queries and broken backpressure."
            : `Sequential await inside ${loopKind} risks N+1 query/network amplification.`,
          snippet: compactSnippet(node.getText()),
          remediation: isForEach
            ? "Replace .forEach(async ...) with a batched query (e.g., WHERE id = ANY($1)) or bounded Promise.all over chunked batches."
            : "Batch queries outside the loop (e.g., WHERE id = ANY($1)) or use Promise.all with bounded concurrency.",
        });
      }
    }
  });

  return findings;
}

/**
 * Runs deterministic Stage 1 ts-morph AST analysis across one or more files.
 * Always executes with 0 LLM tokens and $0.00 cost.
 */
export function auditFiles(files: readonly DiffFile[], options: AstAuditOptions = {}): AstAuditResult {
  const startedAt = performance.now();
  const project = getSharedProject();
  const findings: AstFinding[] = [];
  let filesScanned = 0;

  for (const file of files) {
    if (!isSupportedScriptPath(file.path)) {
      continue;
    }

    filesScanned += 1;
    fileSequence += 1;
    const sanitizedName = file.path.replace(/[^a-zA-Z0-9._-]/g, "_");
    const virtualPath = `/__sentinx_${fileSequence}_${sanitizedName}`;
    const sourceFile = project.createSourceFile(virtualPath, file.content, { overwrite: true });

    try {
      findings.push(...scanSourceFile(sourceFile, file.path));
    } finally {
      project.removeSourceFile(sourceFile);
    }
  }

  const criticalCount = findings.filter((f) => f.severity === "critical").length;
  const highCount = findings.filter((f) => f.severity === "high").length;
  const shortCircuitEnabled = options.shortCircuitOnCritical ?? true;
  const durationMs = Number((performance.now() - startedAt).toFixed(2));

  return AstAuditResultSchema.parse({
    findings,
    filesScanned,
    criticalCount,
    highCount,
    shortCircuited: shortCircuitEnabled && criticalCount > 0,
    durationMs,
    tokensUsed: 0,
    costUsd: 0,
  });
}

/**
 * Convenience helper for auditing a single source snippet.
 */
export function auditSourceCode(
  filePath: string,
  content: string,
  options: AstAuditOptions = {},
): AstAuditResult {
  return auditFiles([{ path: filePath, content }], options);
}
