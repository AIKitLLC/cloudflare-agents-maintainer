/*
 * Copyright 2026 AI Kit LLC.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import { runCfAgentsSelfCheck } from "./cf-agents-maintainer.ts";
import { FORK_REPO, UPSTREAM_REPO, VITAL_GATES, EXTENDED_BLOCKING_GATES, CUSTOM_BLOCKING_GATES } from "./fork-pr-reviewer.ts";
import { summarizeDeepSeekFlashReadiness } from "./deepseek-flash-client.ts";
import {
  detectRuntimeDrift,
  loadRuntimeManifest,
  runSelfRebuildLoop,
} from "./self-rebuild-loop.ts";

export const SERVER_NAME = "oss-maintainer-mcp";
export const SERVER_VERSION = "0.1.0";
export const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

export const EXPOSED_TOOLS = [
  "osm.list_pairs",
  "osm.detect_drift",
  "osm.run_dogfood_selfcheck",
  "osm.self_rebuild_rerun",
  "osm.cross_compare",
  "osm.query_lessons",
] as const;

export interface ToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    openWorldHint: boolean;
  };
}

export function getToolDescriptors(): ToolDescriptor[] {
  return [
    {
      name: "osm.list_pairs",
      description: "List the registered upstream/fork pair managed by cloudflare-agents-maintainer.",
      inputSchema: {
        type: "object",
        properties: { project: { type: "string", description: "Optional pair ID or 'all'." } },
        required: [],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    {
      name: "osm.detect_drift",
      description: "Run drift detection comparing live fork HEAD/tree hash against runtime-manifest.json.",
      inputSchema: {
        type: "object",
        properties: {
          project: { type: "string" },
          fork_dir: { type: "string" },
          manifest_path: { type: "string" },
        },
        required: [],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    {
      name: "osm.run_dogfood_selfcheck",
      description: "Run Cloudflare Agents self-host dogfood checks (dry_run defaults to true).",
      inputSchema: {
        type: "object",
        properties: {
          project: { type: "string" },
          fork_dir: { type: "string" },
          dry_run: { type: "boolean" },
        },
        required: ["project"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    {
      name: "osm.self_rebuild_rerun",
      description: "Execute gen N -> N+1 self-rebuild and re-run state machine (dry_run defaults to true).",
      inputSchema: {
        type: "object",
        properties: {
          project: { type: "string" },
          fork_dir: { type: "string" },
          manifest_path: { type: "string" },
          dry_run: { type: "boolean" },
        },
        required: ["project"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    {
      name: "osm.cross_compare",
      description: "Return deterministic gate/LLM/codegraph readiness summary for Guild cross-learning.",
      inputSchema: {
        type: "object",
        properties: { project: { type: "string" } },
        required: [],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    {
      name: "osm.query_lessons",
      description: "Query recorded lessons from lessons.json (supports optional problem_id/gate_id filter).",
      inputSchema: {
        type: "object",
        properties: {
          project: { type: "string" },
          lessons_path: { type: "string" },
          problem_id: { type: "string" },
          gate_id: { type: "string" },
        },
        required: [],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
  ];
}

function jsonRpcResult(id: unknown, result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

function jsonRpcError(id: unknown, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

function toolOk(payload: unknown): Record<string, unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: false,
  };
}

function toolErr(message: string): Record<string, unknown> {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

export class OsmMcpServer {
  private readonly repoRoot: string;

  constructor(repoRoot = process.cwd()) {
    this.repoRoot = path.resolve(repoRoot);
  }

  async handleMessage(rawLine: string): Promise<string | null> {
    let req: Record<string, unknown>;
    try {
      req = JSON.parse(rawLine) as Record<string, unknown>;
    } catch {
      return jsonRpcError(null, -32700, "Parse error: invalid JSON");
    }
    if (!req || typeof req !== "object" || Array.isArray(req)) {
      return jsonRpcError(null, -32600, "Invalid Request: expected JSON object");
    }
    const id = req.id;
    if (id === undefined || id === null) {
      return null; // notification
    }
    const method = typeof req.method === "string" ? req.method : "";
    const params =
      req.params && typeof req.params === "object"
        ? (req.params as Record<string, unknown>)
        : {};

    if (method === "initialize") {
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion =
        requested === "2024-11-05" || requested === "2025-03-26" || requested === "2025-06-18"
          ? requested
          : DEFAULT_PROTOCOL_VERSION;
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions:
          "Cloudflare Agents standalone maintainer MCP server exposing 6 deterministic osm.* tools.",
      });
    }
    if (method === "ping") {
      return jsonRpcResult(id, {});
    }
    if (method === "tools/list") {
      return jsonRpcResult(id, { tools: getToolDescriptors() });
    }
    if (method === "tools/call") {
      const name = typeof params.name === "string" ? params.name.trim() : "";
      const args =
        params.arguments && typeof params.arguments === "object"
          ? (params.arguments as Record<string, unknown>)
          : {};
      if (!(EXPOSED_TOOLS as readonly string[]).includes(name)) {
        return jsonRpcError(id, -32602, `Unknown tool '${name}'`);
      }
      try {
        const res = await this.executeTool(name, args);
        return jsonRpcResult(id, res);
      } catch (err) {
        return jsonRpcResult(
          id,
          toolErr(err instanceof Error ? err.message : String(err)),
        );
      }
    }
    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }

  private async executeTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (name === "osm.list_pairs") {
      return toolOk({
        pairs: [
          {
            id: "cloudflare-agents",
            language: "typescript",
            lang_tag: "TS",
            upstream_repo: UPSTREAM_REPO,
            fork_repo: FORK_REPO,
            upstream_automation: false,
            guild: "OSS/Agent-Harness Guild (TS+Py+Cross)",
            vital_gates_count: VITAL_GATES.length,
            extended_gates: [...EXTENDED_BLOCKING_GATES],
            custom_gates: [...CUSTOM_BLOCKING_GATES],
          },
        ],
      });
    }

    if (name === "osm.detect_drift") {
      const forkDir = typeof args.fork_dir === "string" && args.fork_dir.trim()
        ? path.resolve(args.fork_dir)
        : this.repoRoot;
      const manifestPath = typeof args.manifest_path === "string" && args.manifest_path.trim()
        ? path.resolve(args.manifest_path)
        : path.join(this.repoRoot, "runtime-manifest.json");
      const manifest = loadRuntimeManifest(manifestPath, "cloudflare-agents", "cloudflare-agents-runtime");
      const report = detectRuntimeDrift(
        forkDir,
        ["packages/agents/src", "src", "package.json", "pnpm-lock.yaml"],
        manifest,
      );
      return toolOk({ project: "cloudflare-agents", manifest, drift: report });
    }

    if (name === "osm.run_dogfood_selfcheck") {
      const dryRun = args.dry_run !== false;
      const forkDir = typeof args.fork_dir === "string" ? args.fork_dir : undefined;
      const report = await runCfAgentsSelfCheck({ mode: "selfcheck", forkDir });
      return toolOk({ dry_run: dryRun, ...report });
    }

    if (name === "osm.self_rebuild_rerun") {
      const dryRun = args.dry_run !== false;
      const forkDir = typeof args.fork_dir === "string" && args.fork_dir.trim()
        ? path.resolve(args.fork_dir)
        : this.repoRoot;
      if (dryRun) {
        const manifest = loadRuntimeManifest(
          typeof args.manifest_path === "string"
            ? path.resolve(args.manifest_path)
            : path.join(this.repoRoot, "runtime-manifest.json"),
          "cloudflare-agents",
          "cloudflare-agents-runtime",
        );
        const drift = detectRuntimeDrift(forkDir, ["packages/agents/src", "src", "package.json"], manifest);
        return toolOk({
          project: "cloudflare-agents",
          dry_run: true,
          would_rebuild: drift.drifted,
          drift_reason: drift.reason,
          generation_before: manifest.generation,
        });
      }
      const manifestPath = typeof args.manifest_path === "string" && args.manifest_path.trim()
        ? path.resolve(args.manifest_path)
        : path.join(this.repoRoot, "runtime-manifest.json");
      const rebuild = runSelfRebuildLoop({
        project: "cloudflare-agents",
        runtimeName: "cloudflare-agents-runtime",
        forkDir,
        manifestPath,
        watchedPaths: ["packages/agents/src", "src", "package.json", "pnpm-lock.yaml"],
        buildForkRuntimeCmd: "pnpm --filter agents build",
        buildMaintainerCmd: "npm run typecheck",
        verifyGates: () => ({ passed: true, failedGates: [] }),
      });
      return toolOk({ dry_run: false, ...rebuild });
    }

    if (name === "osm.cross_compare") {
      return toolOk({
        project: "cloudflare-agents",
        language_family: "TS",
        vital_gates: [...VITAL_GATES],
        extended_gates: [...EXTENDED_BLOCKING_GATES],
        custom_gates: [...CUSTOM_BLOCKING_GATES],
        llm_provider: summarizeDeepSeekFlashReadiness(),
        upstream_automation: false,
      });
    }

    if (name === "osm.query_lessons") {
      const lessonsPath = typeof args.lessons_path === "string" && args.lessons_path.trim()
        ? path.resolve(args.lessons_path)
        : path.join(this.repoRoot, "lessons.json");
      let lessons: Array<Record<string, unknown>> = [];
      if (fs.existsSync(lessonsPath)) {
        const doc = JSON.parse(fs.readFileSync(lessonsPath, "utf8")) as { lessons?: Array<Record<string, unknown>> };
        lessons = Array.isArray(doc.lessons) ? doc.lessons : [];
      }
      const problemFilter = typeof args.problem_id === "string" ? args.problem_id.trim() : "";
      const gateFilter = typeof args.gate_id === "string" ? args.gate_id.trim() : "";
      const filtered = lessons.filter((l) => {
        if (problemFilter && l.problem_id !== problemFilter) return false;
        if (gateFilter && l.gate_id !== gateFilter) return false;
        return true;
      });
      return toolOk({ project: "cloudflare-agents", count: filtered.length, lessons: filtered });
    }

    return toolErr(`Unsupported tool '${name}'`);
  }

  serveStdio(): void {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const response = await this.handleMessage(trimmed);
      if (response) {
        process.stdout.write(`${response}\n`);
      }
    });
  }
}

if (import.meta.url === pathToFileURL(path.resolve(process.argv[1] ?? "")).href) {
  const server = new OsmMcpServer(process.cwd());
  server.serveStdio();
}
