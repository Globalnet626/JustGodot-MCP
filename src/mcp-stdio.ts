import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig } from "./config.js";
import { TOOLS, parseToolInput, toolAdvertisedDescription, toolAdvertisedZod } from "./contract.js";
import { Host } from "./host.js";
import { fail, getMcpImage, type ToolResult } from "./result.js";

const config = loadConfig({ detachProcesses: false, killOnClose: true });
const host = new Host(config);
const server = new McpServer({ name: "godot-mcp", version: "0.1.0" });
let closing = false;
let inFlight = 0;
let drainResolvers: (() => void)[] = [];
let shutdownPromise: Promise<void> | null = null;

for (const tool of TOOLS) {
  server.registerTool(tool.name, {
    description: toolAdvertisedDescription(tool.name),
    inputSchema: toolAdvertisedZod(tool.name),
  }, async (args: unknown) => {
    if (closing) {
      return toolResponse(fail("STOPPING", "MCP server is shutting down.", false));
    }
    inFlight += 1;
    try {
      const parsed = parseToolInput(tool.name, args ?? {});
      if (!parsed.ok) throw new McpError(ErrorCode.InvalidParams, parsed.message);
      const result = await host.call(tool.name, parsed.value);
      return toolResponse(result);
    } finally {
      inFlight -= 1;
      if (inFlight === 0 && drainResolvers.length > 0) {
        const resolvers = drainResolvers;
        drainResolvers = [];
        for (const resolve of resolvers) resolve();
      }
    }
  });
}

function toolResponse(result: ToolResult) {
  const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [
    { type: "text" as const, text: JSON.stringify(result) },
  ];
  if (result.ok) {
    const image = getMcpImage(result);
    if (image) {
      content.push({ type: "image" as const, data: image.data_b64, mimeType: image.mime_type });
    }
  }
  return {
    content,
    isError: !result.ok,
  };
}

function waitForDrain(timeoutMs: number): Promise<void> {
  if (inFlight === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      drainResolvers = drainResolvers.filter((fn) => fn !== done);
      resolve();
    }, timeoutMs);
    timer.unref();
    drainResolvers.push(done);
  });
}

function shutdown(exitCode = 0, forceOnRepeat = false): Promise<void> {
  if (shutdownPromise) {
    if (forceOnRepeat) process.exit(1);
    return shutdownPromise;
  }
  closing = true;
  const hardTimeoutMs = Math.max(10_000, config.deadlines.stopMs * 2);
  const hardTimer = setTimeout(() => {
    process.exit(exitCode === 0 ? 1 : exitCode);
  }, hardTimeoutMs);
  hardTimer.unref();
  shutdownPromise = (async () => {
    await waitForDrain(Math.min(3_000, config.deadlines.stopMs));
    await host.close().catch(() => undefined);
  })().finally(() => {
    clearTimeout(hardTimer);
    process.exit(exitCode);
  });
  return shutdownPromise;
}

const transport = new StdioServerTransport();
await server.connect(transport);
process.stdin.on("close", () => {
  void shutdown(0, false);
});
process.on("SIGINT", () => {
  void shutdown(0, true);
});
process.on("SIGTERM", () => {
  void shutdown(0, true);
});
