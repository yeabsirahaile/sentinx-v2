import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { warmupAstAnalyzer } from "../ast/analyzer.js";
import { closeDatabasePool } from "../db/pool.js";
import { createSentinXMcpServer } from "./server.js";

/**
 * Stdio MCP entrypoint for direct inspection:
 *   npx @modelcontextprotocol/inspector pnpm --filter @sentinx/api start:mcp
 *
 * IMPORTANT: Never write non-protocol logs to stdout in stdio transport mode.
 */
async function main(): Promise<void> {
  warmupAstAnalyzer();
  const server = createSentinXMcpServer();
  const transport = new StdioServerTransport();

  await server.connect(transport);
  console.error("[sentinx-mcp] Connected via stdio transport (3 tools registered)");

  const shutdown = async (): Promise<void> => {
    await server.close();
    await closeDatabasePool();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error("[sentinx-mcp] Fatal error:", err);
  process.exit(1);
});
