import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { createSentinXMcpServer } from "../mcp/server.js";

/**
 * Stateless Streamable HTTP MCP transport mounted at `/mcp`.
 * Each request creates a fresh McpServer + Transport pair and disposes both
 * on response close so there is zero session memory leak on free-tier hosts.
 */
export const mcpRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.post("/mcp", async (request, reply) => {
    const server = createSentinXMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    reply.hijack();

    reply.raw.on("close", () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch (err) {
      app.log.error({ err }, "MCP Streamable HTTP request failed");
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { "Content-Type": "application/json" });
        reply.raw.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: "Internal MCP server error",
            },
            id: null,
          }),
        );
      }
    }
  });

  app.get("/mcp", async (_request, reply) => {
    return reply.code(405).send({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Method not allowed. Use POST /mcp in stateless Streamable HTTP mode.",
      },
      id: null,
    });
  });

  app.delete("/mcp", async (_request, reply) => {
    return reply.code(405).send({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Method not allowed. Sessions are disabled in stateless Streamable HTTP mode.",
      },
      id: null,
    });
  });
};
