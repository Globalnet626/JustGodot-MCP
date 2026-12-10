import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { packageRootFromHere } from "./config.js";
import { childEnv } from "./env.js";
import { repoRootFromPackage } from "./layout.js";

export interface SmokeReport {
  protocol_version: string;
  supported_protocol_versions: readonly string[];
  sdk: string;
  server: string;
  tools: string[];
  project_count: number | null;
}

export async function runMcpSmoke(): Promise<SmokeReport> {
  const root = packageRootFromHere();
  const workspace = process.env.GODOT_MCP_WORKSPACE ?? repoRootFromPackage();
  const serverJs = path.join(root, "dist", "mcp-stdio.js");
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "godot-mcp-smoke-"));
  const empty = path.join(tmpRoot, "smoke-empty");
  const artifactRoot = path.join(tmpRoot, "artifacts");
  fs.mkdirSync(empty, { recursive: true });
  const smokeEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(childEnv({ GODOT_MCP_WORKSPACE: workspace }))) {
    if (value !== undefined) smokeEnv[key] = value;
  }
  smokeEnv.GODOT_MCP_WORKSPACE = workspace;
  smokeEnv.GODOT_MCP_ARTIFACT_ROOT = artifactRoot;
  smokeEnv.GODOT_MCP_ALLOWED_ROOTS = `${workspace};${tmpRoot}`;

  const client = new Client({ name: "godot-mcp-smoke", version: "0.1.0" });
  try {
    const raw = await rawInitialize(serverJs, smokeEnv);
    const parsed = JSON.parse(raw) as { result?: { protocolVersion?: string; serverInfo?: { name?: string } } };
    const protocol = parsed.result?.protocolVersion;
    if (protocol !== LATEST_PROTOCOL_VERSION) {
      throw new Error(`Expected negotiated protocol ${LATEST_PROTOCOL_VERSION}, received ${protocol ?? "none"}.`);
    }
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverJs],
      env: smokeEnv,
      stderr: "pipe",
    });
    transport.stderr?.on("data", () => undefined);
    await client.connect(transport);
    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name).sort();
    const required = [
      "godot_projects",
      "godot_validate",
      "godot_test",
      "godot_session",
      "godot_state",
      "godot_scenario",
      "godot_sequence",
      "godot_intent",
      "godot_capture",
      "godot_artifact",
    ];
    for (const name of required) {
      if (!names.includes(name)) throw new Error(`MCP tools/list is missing ${name}.`);
    }
    const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
    for (const name of required) {
      const schema = byName.get(name)?.inputSchema as { type?: string; properties?: Record<string, unknown> } | undefined;
      const props = schema?.properties;
      if (!schema || schema.type !== "object" || !props || Object.keys(props).length === 0) {
        throw new Error(`MCP tools/list advertised an empty inputSchema for ${name}: ${JSON.stringify(schema)}`);
      }
    }
    const sessionProps = (byName.get("godot_session")?.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    const scenarioProps = (byName.get("godot_scenario")?.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    const sequenceProps = (byName.get("godot_sequence")?.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    const intentTool = byName.get("godot_intent");
    const intentProps = (intentTool?.inputSchema as {
      properties?: {
        intent_id?: { description?: string };
        values?: { properties?: Record<string, { description?: string }> };
      };
    })?.properties ?? {};
    if (!sessionProps.action || !scenarioProps.action || !scenarioProps.ticks || !sequenceProps.action || !sequenceProps.steps || !intentProps.intent_id || !intentProps.values?.properties || Object.keys(intentProps.values.properties).length === 0) {
      throw new Error("Discriminated MCP tool schemas did not expose expected fields.");
    }
    const intentGuide = `${intentTool?.description ?? ""} ${intentProps.intent_id.description ?? ""}`;
    for (const expectedIntent of ["boost", "hand_grip", "head_sample", "set_tuning", "recenter"]) {
      if (!intentGuide.includes(expectedIntent)) {
        throw new Error(`MCP godot_intent metadata missed variant guidance for ${expectedIntent}.`);
      }
    }
    const yawDesc = intentProps.values.properties.yaw?.description ?? "";
    if (!yawDesc.includes("[yaw]") || !yawDesc.includes("[head_sample]")) {
      throw new Error(`MCP godot_intent values.yaw description did not distinguish per-intent bounds: ${yawDesc}`);
    }
    const called = await client.callTool({ name: "godot_projects", arguments: { roots: [empty] } });
    const text = textContent(called);
    const body = JSON.parse(text) as { ok?: boolean; data?: { projects?: unknown[] } };
    if (!body.ok) throw new Error(`godot_projects smoke call failed: ${text}`);
    const sessionListed = await client.callTool({ name: "godot_session", arguments: { action: "list" } });
    const sessionListBody = JSON.parse(textContent(sessionListed)) as { ok?: boolean; data?: { sessions?: unknown[] } };
    if (!sessionListBody.ok || !Array.isArray(sessionListBody.data?.sessions)) {
      throw new Error(`godot_session list smoke call failed: ${textContent(sessionListed)}`);
    }
    const recsListed = await client.callTool({ name: "godot_session", arguments: { action: "recordings" } });
    const recsBody = JSON.parse(textContent(recsListed)) as { ok?: boolean; data?: { recordings?: unknown[] } };
    if (!recsBody.ok || !Array.isArray(recsBody.data?.recordings)) {
      throw new Error(`godot_session recordings smoke call failed: ${textContent(recsListed)}`);
    }
    const pruned = await client.callTool({ name: "godot_session", arguments: { action: "prune", dry_run: true } });
    const pruneBody = JSON.parse(textContent(pruned)) as { ok?: boolean; data?: { dry_run?: boolean } };
    if (!pruneBody.ok || pruneBody.data?.dry_run !== true) {
      throw new Error(`godot_session prune smoke call failed: ${textContent(pruned)}`);
    }
    let invalidVariantRejected = false;
    try {
      const bad = await client.callTool({
        name: "godot_scenario",
        arguments: { action: "resume", session_id: "ses_smoke", lease: "lease_smoke", expected_epoch: 1, ticks: 5 },
      });
      if ((bad as { isError?: boolean }).isError === true) invalidVariantRejected = true;
    } catch {
      invalidVariantRejected = true;
    }
    if (!invalidVariantRejected) {
      throw new Error("Discriminated variant validation did not reject extra ticks on resume.");
    }
    return {
      protocol_version: protocol,
      supported_protocol_versions: SUPPORTED_PROTOCOL_VERSIONS,
      sdk: "@modelcontextprotocol/sdk@1.32.2",
      server: parsed.result?.serverInfo?.name ?? "godot-mcp",
      tools: names,
      project_count: body.data?.projects?.length ?? null,
    };
  } finally {
    await client.close().catch(() => undefined);
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

function textContent(result: unknown): string {
  const contentValue = (result as { content?: unknown }).content;
  const content = Array.isArray(contentValue) ? contentValue : [];
  const text = content.find((item) => item && typeof item === "object" && (item as { type?: string }).type === "text") as { text?: string } | undefined;
  if (!text?.text) throw new Error("MCP tool result did not include text content.");
  return text.text;
}

function rawInitialize(serverJs: string, env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverJs], { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`MCP initialize produced no protocol response: ${out}`));
    }, 8000);
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      const line = out.split(/\r?\n/).find((item) => item.includes("protocolVersion"));
      if (!line || settled) return;
      settled = true;
      clearTimeout(timer);
      child.once("close", () => resolve(line));
      child.stdin.end();
      child.kill();
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "godot-mcp-raw", version: "0.1.0" },
      },
    })}\n`);
  });
}

if (process.argv[1] && process.argv[1].endsWith("mcp-smoke.js")) {
  runMcpSmoke().then((report) => {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  }).catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
    process.exit(1);
  });
}
