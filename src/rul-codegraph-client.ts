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

import { spawn, spawnSync } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { extractTsCodeGraph } from "./ts-graph-extractor.ts";
import type { BarrelCycle, DeadExport, TsCodeGraph, TsSymbolNode } from "./ts-graph-extractor.ts";

const PROTOCOL_VERSION = "2024-11-05";
const SECRET_ENV_PATTERN =
  /(TOKEN|KEY|SECRET|PASS|AUTH|CREDENTIAL|JDBC|DATABASE_URL|DSN|COOKIE|PRIVATE)/i;

export class RuliteMcpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuliteMcpError";
  }
}

export interface CodegraphReceipt {
  schema_version: "1.0";
  project: string;
  language: "typescript";
  mcp_binary_version: string;
  ingested_nodes: number;
  ingested_edges: number;
  codegraph_calls: number;
  blast_radius_calls: number;
  lookup_calls: number;
  max_affected_nodes: number;
  hub_fanout_delta: number;
  passed: boolean;
  timestamp: string;
}

export interface BlastRadiusHit {
  id: string;
  name: string;
  kind: string;
  path: string;
  line: number;
  fanIn: number;
  fanOut: number;
}

export interface BlastRadiusReport {
  query: string;
  seeds: BlastRadiusHit[];
  affectedNodes: string[];
  affectedNodeCount: number;
  backend: "native-graph" | "rulite-doc-sql";
}

export interface TsIngestResult {
  backend: "native-graph" | "rulite-doc-sql";
  nativeHandle: string | null;
  docHandle: string | null;
  nodesTable: string | null;
  edgesTable: string | null;
  ingestedNodes: number;
  ingestedEdges: number;
  graph: TsCodeGraph;
}

export interface ReceiptPolicy {
  project: string;
  maxBlastRadiusNodes: number;
  minCodegraphCalls: number;
  hubFanoutDelta?: number;
  extraGatePass?: boolean;
}

/**
 * Strips credential/secret environment variables before spawning child subprocesses.
 */
export function scrubEnvironment(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (SECRET_ENV_PATTERN.test(key)) continue;
    clean[key] = value;
  }
  return clean;
}

export function resolveRuliteBinaryPath(explicitPath?: string): string | null {
  const candidates: string[] = [];
  if (explicitPath && explicitPath.trim().length > 0) {
    const expanded = explicitPath.startsWith("~/")
      ? path.join(os.homedir(), explicitPath.slice(2))
      : explicitPath;
    candidates.push(expanded);
  }
  if (process.env.OSM_RULITE_MCP_BIN?.trim()) {
    candidates.push(process.env.OSM_RULITE_MCP_BIN.trim());
  }
  candidates.push(path.join(os.homedir(), ".local", "bin", "rulite-mcp"));
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    candidates.push(path.join(dir, "rulite-mcp"));
  }

  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const stat = fs.statSync(candidate);
      if (stat.isFile()) {
        return candidate;
      }
    } catch {
      // keep searching
    }
  }
  return null;
}

export function queryRuliteVersion(binaryPath: string): string {
  const res = spawnSync(binaryPath, ["--version"], {
    encoding: "utf8",
    env: scrubEnvironment(),
    timeout: 5000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.status !== 0) {
    return "unknown";
  }
  const out = (res.stdout || res.stderr || "").trim();
  return out.length > 0 ? out.split("\n")[0].trim() : "unknown";
}

function sqlLiteral(value: string): string {
  const sanitized = value.replace(/[\0\r\n]/g, " ").replace(/'/g, "''");
  return `'${sanitized}'`;
}

function redactSnippet(text: string, maxLen = 200): string {
  const cleaned = text.replace(/[\r\n]+/g, " ").trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}...` : cleaned;
}

interface PendingRpc {
  resolve: (value: Record<string, unknown>) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Bounded stdio JSON-RPC 2.0 client for `rulite-mcp` (`--rows 0`).
 * Works natively on both Node 22 (`node --experimental-strip-types`) and Bun.
 */
export class RulCodegraphClient {
  private readonly binaryPath: string;
  private readonly timeoutMs: number;
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly rl: readline.Interface;
  private readonly pending = new Map<number, PendingRpc>();
  private nextId = 1;
  private closed = false;
  private tableSeq = 0;

  // Receipt telemetry counters
  public readonly binaryVersion: string;
  public codegraphCalls = 0;
  public blastRadiusCalls = 0;
  public lookupCalls = 0;
  public maxAffectedNodes = 0;
  public lastIngest: TsIngestResult | null = null;

  private constructor(
    binaryPath: string,
    binaryVersion: string,
    proc: ChildProcessWithoutNullStreams,
    timeoutMs: number,
  ) {
    this.binaryPath = binaryPath;
    this.binaryVersion = binaryVersion;
    this.proc = proc;
    this.timeoutMs = timeoutMs;
    this.rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });

    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }
      const id = typeof parsed.id === "number" ? parsed.id : null;
      if (id === null) return;
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      clearTimeout(entry.timer);

      if (parsed.error && typeof parsed.error === "object") {
        const errObj = parsed.error as Record<string, unknown>;
        const code = typeof errObj.code === "number" ? errObj.code : -1;
        const msg =
          typeof errObj.message === "string" ? redactSnippet(errObj.message) : "unknown error";
        entry.reject(new RuliteMcpError(`rulite-mcp JSON-RPC error (${code}): ${msg}`));
        return;
      }
      const result =
        parsed.result && typeof parsed.result === "object"
          ? (parsed.result as Record<string, unknown>)
          : {};
      entry.resolve(result);
    });

    const failAll = (reason: string): void => {
      if (this.closed) return;
      this.closed = true;
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new RuliteMcpError(reason));
        this.pending.delete(id);
      }
    };

    proc.on("exit", (code, signal) => {
      failAll(`rulite-mcp exited (code=${String(code)}, signal=${String(signal)})`);
    });
    proc.on("error", (err) => {
      failAll(`rulite-mcp process error: ${redactSnippet(err.message)}`);
    });
  }

  static async start(options?: {
    binaryPath?: string;
    timeoutMs?: number;
    rows?: number;
  }): Promise<RulCodegraphClient> {
    const resolved = resolveRuliteBinaryPath(options?.binaryPath);
    if (!resolved) {
      throw new RuliteMcpError(
        "rulite-mcp binary not found (run scripts/build-rulite-mcp.sh or set OSM_RULITE_MCP_BIN)",
      );
    }
    const rows = options?.rows ?? 0;
    if (rows < 0) {
      throw new RuliteMcpError("rows must be non-negative");
    }
    const timeoutMs = Math.max(250, options?.timeoutMs ?? 15_000);
    const version = queryRuliteVersion(resolved);
    const proc = spawn(resolved, ["--rows", String(rows)], {
      env: scrubEnvironment(),
      stdio: ["pipe", "pipe", "ignore"],
    }) as ChildProcessWithoutNullStreams;

    const client = new RulCodegraphClient(resolved, version, proc, timeoutMs);
    try {
      await client.rpc("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "oss-maintainer-ts", version: "0.1.0" },
      });
      client.notify("notifications/initialized", {});
      return client;
    } catch (err) {
      await client.close();
      throw err;
    }
  }

  getResolvedBinaryPath(): string {
    return this.binaryPath;
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (this.closed) {
      throw new RuliteMcpError("rulite-mcp client is closed");
    }
    const payload = JSON.stringify({ jsonrpc: "2.0", method, params });
    this.proc.stdin.write(`${payload}\n`);
  }

  private rpc(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new RuliteMcpError("rulite-mcp client is closed"));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.proc.kill("SIGKILL");
        reject(new RuliteMcpError(`rulite-mcp RPC '${method}' timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(`${payload}\n`);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(
          new RuliteMcpError(
            `rulite-mcp stdin write failed: ${redactSnippet(err instanceof Error ? err.message : String(err))}`,
          ),
        );
      }
    });
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const result = await this.rpc("tools/call", { name, arguments: args });
    if (result.isError === true) {
      const content = Array.isArray(result.content) ? result.content : [];
      const first = content[0] as Record<string, unknown> | undefined;
      const msg = typeof first?.text === "string" ? redactSnippet(first.text, 220) : "unknown tool error";
      throw new RuliteMcpError(`rulite-mcp tool error (${name}): ${msg}`);
    }
    if (result.structuredContent && typeof result.structuredContent === "object") {
      return result.structuredContent as Record<string, unknown>;
    }
    const content = Array.isArray(result.content) ? result.content : [];
    const first = content[0] as Record<string, unknown> | undefined;
    if (typeof first?.text === "string" && first.text.trim().length > 0) {
      try {
        return JSON.parse(first.text) as Record<string, unknown>;
      } catch {
        return { text: first.text };
      }
    }
    return {};
  }

  async searchCatalog(query = "", limit = 32): Promise<Record<string, unknown>> {
    const safeLimit = Math.max(0, Math.min(32, limit));
    return this.callTool("rulite.search", { query, limit: safeLimit });
  }

  async execute(op: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.callTool("rulite.execute", { op, arguments: args });
  }

  async describe(): Promise<Record<string, unknown>> {
    return this.execute("describe", {});
  }

  async sqlQuery(sql: string): Promise<Record<string, unknown>> {
    return this.execute("sql_query", { sql });
  }

  async graphHotspots(): Promise<Record<string, unknown>> {
    const ingest = this.lastIngest;
    if (!ingest || ingest.backend !== "native-graph" || !ingest.nativeHandle) {
      throw new RuliteMcpError("native graph handle required for graph_hotspots");
    }
    this.codegraphCalls += 1;
    return this.execute("graph_hotspots", { handle: ingest.nativeHandle });
  }

  async arcadeReport(mode: "summary" | "full" = "summary"): Promise<Record<string, unknown>> {
    const ingest = this.lastIngest;
    if (!ingest || ingest.backend !== "native-graph" || !ingest.nativeHandle) {
      throw new RuliteMcpError("native graph handle required for arcade_report");
    }
    this.codegraphCalls += 1;
    return this.execute("arcade_report", { handle: ingest.nativeHandle, mode });
  }

  /**
   * Indexes a TypeScript repository into `rulite-mcp`.
   * Passes `lang: "ts"` to native `graph_ingest` (required by rulite-mcp 0.2.0+335377d1;
   * `"typescript"` fails with RUL-H010). Falls back to `doc_ingest` + `sql_query` tables
   * backed by `extractTsCodeGraph` if native ingest fails or returns zero nodes.
   */
  async ingestTypeScriptRepo(repoDir: string): Promise<TsIngestResult> {
    const absDir = path.resolve(repoDir);
    const graph = extractTsCodeGraph(absDir, { excludeTests: true, maxFiles: 2000 });

    // 1. Native oxc-AST graph_ingest (`lang: "ts"`).
    try {
      const nativeRes = await this.execute("graph_ingest", {
        path: absDir,
        lang: "ts",
      });
      const handle = typeof nativeRes.handle === "string" ? nativeRes.handle : "";
      const nodes = typeof nativeRes.nodes === "number" ? nativeRes.nodes : 0;
      const edges = typeof nativeRes.edges === "number" ? nativeRes.edges : 0;
      if (handle.length > 0 && nodes > 0) {
        this.codegraphCalls += 1;
        const result: TsIngestResult = {
          backend: "native-graph",
          nativeHandle: handle,
          docHandle: null,
          nodesTable: null,
          edgesTable: null,
          ingestedNodes: nodes,
          ingestedEdges: edges,
          graph,
        };
        this.lastIngest = result;
        return result;
      }
    } catch {
      // Fall through cleanly to doc_ingest + rulite-sql fallback for older binaries.
    }

    // 2. Fallback: index TS symbols & ESM import edges via doc_ingest + sql_query.
    const docs = graph.nodes.slice(0, 500).map((node) => ({
      id: node.id,
      kind: node.kind,
      title: `${node.name} (${node.path}:${node.line})`,
      body: `${node.exported ? "export " : ""}${node.kind} ${node.name} in ${node.path} fanIn=${node.fanIn} fanOut=${node.fanOut}`,
      meta: `path=${node.path};line=${node.line}`,
    }));

    let docHandle: string | null = null;
    if (docs.length > 0) {
      const ingRes = await this.execute("doc_ingest", { docs });
      docHandle = typeof ingRes.handle === "string" ? ingRes.handle : null;
    }

    this.tableSeq += 1;
    const nodesTable = `ts_cg_nodes_${this.tableSeq}`;
    const edgesTable = `ts_cg_edges_${this.tableSeq}`;

    await this.sqlQuery(
      `CREATE TABLE ${nodesTable} (id TEXT, name TEXT, kind TEXT, path TEXT, line INTEGER, fan_in INTEGER, fan_out INTEGER)`,
    );
    await this.sqlQuery(
      `CREATE TABLE ${edgesTable} (from_path TEXT, to_path TEXT, kind TEXT, line INTEGER)`,
    );

    for (let i = 0; i < graph.nodes.length; i += 100) {
      const chunk = graph.nodes.slice(i, i + 100);
      const values = chunk
        .map(
          (n) =>
            `(${sqlLiteral(n.id)},${sqlLiteral(n.name)},${sqlLiteral(n.kind)},${sqlLiteral(n.path)},${n.line},${n.fanIn},${n.fanOut})`,
        )
        .join(",");
      await this.sqlQuery(`INSERT INTO ${nodesTable} VALUES ${values}`);
    }

    for (let i = 0; i < graph.edges.length; i += 100) {
      const chunk = graph.edges.slice(i, i + 100);
      const values = chunk
        .map(
          (e) =>
            `(${sqlLiteral(e.fromPath)},${sqlLiteral(e.toPath)},${sqlLiteral(e.kind)},${e.line})`,
        )
        .join(",");
      await this.sqlQuery(`INSERT INTO ${edgesTable} VALUES ${values}`);
    }

    this.codegraphCalls += 1;
    const result: TsIngestResult = {
      backend: "rulite-doc-sql",
      nativeHandle: null,
      docHandle,
      nodesTable,
      edgesTable,
      ingestedNodes: graph.nodes.length,
      ingestedEdges: graph.edges.length,
      graph,
    };
    this.lastIngest = result;
    return result;
  }

  async lookupSymbols(name: string, exact = false): Promise<TsSymbolNode[]> {
    const ingest = this.lastIngest;
    if (!ingest) {
      throw new RuliteMcpError("ingestTypeScriptRepo must be called before lookupSymbols");
    }
    this.codegraphCalls += 1;
    this.lookupCalls += 1;

    if (ingest.backend === "native-graph" && ingest.nativeHandle) {
      const res = await this.execute("graph_lookup", {
        handle: ingest.nativeHandle,
        name: name.trim(),
        exact,
      });
      const rawNodes = Array.isArray(res.nodes) ? res.nodes : [];
      return rawNodes.map((raw) => {
        const n = raw as Record<string, unknown>;
        return {
          id: String(n.id ?? `${n.path}:${n.line}:${n.name}`),
          name: String(n.name ?? ""),
          kind: (String(n.kind ?? "function") as TsSymbolNode["kind"]),
          path: String(n.path ?? ""),
          line: Number(n.line ?? 0),
          exported: true,
          fanIn: Number(n.fan_in ?? 0),
          fanOut: Number(n.fan_out ?? 0),
        };
      });
    }

    const q = name.trim().toLowerCase();
    if (!q) return [];
    const table = ingest.nodesTable;
    if (!table) return [];

    // Query rulite-sql so lookup is MCP-backed
    const sqlRes = await this.sqlQuery(
      `SELECT id, name, kind, path, line, fan_in, fan_out FROM ${table}`,
    );
    const rows = Array.isArray(sqlRes.rows) ? (sqlRes.rows as unknown[][]) : [];
    const matches: TsSymbolNode[] = [];
    for (const row of rows) {
      const symName = String(row[1] ?? "");
      const ok = exact ? symName.toLowerCase() === q : symName.toLowerCase().includes(q);
      if (ok) {
        matches.push({
          id: String(row[0] ?? ""),
          name: symName,
          kind: String(row[2] ?? "function") as TsSymbolNode["kind"],
          path: String(row[3] ?? ""),
          line: Number(row[4] ?? 0),
          exported: true,
          fanIn: Number(row[5] ?? 0),
          fanOut: Number(row[6] ?? 0),
        });
      }
    }
    return matches;
  }

  async blastRadius(queryText: string, k = 5, hops = 2): Promise<BlastRadiusReport> {
    const ingest = this.lastIngest;
    if (!ingest) {
      throw new RuliteMcpError("ingestTypeScriptRepo must be called before blastRadius");
    }
    this.codegraphCalls += 1;
    this.blastRadiusCalls += 1;

    if (ingest.backend === "native-graph" && ingest.nativeHandle) {
      const res = await this.execute("graph_blast_radius", {
        handle: ingest.nativeHandle,
        query_text: queryText,
        k: Math.max(1, Math.min(100, k)),
        hops: Math.max(0, Math.min(8, hops)),
      });
      const rawSeeds = Array.isArray(res.seeds) ? res.seeds : [];
      const seeds: BlastRadiusHit[] = rawSeeds.map((raw) => {
        const s = raw as Record<string, unknown>;
        return {
          id: String(s.id ?? ""),
          name: String(s.name ?? ""),
          kind: String(s.kind ?? ""),
          path: String(s.path ?? ""),
          line: Number(s.line ?? 0),
          fanIn: Number(s.fan_in ?? 0),
          fanOut: Number(s.fan_out ?? 0),
        };
      });
      const affectedCount =
        typeof res.node_count === "number" ? res.node_count : seeds.length;
      if (affectedCount > this.maxAffectedNodes) {
        this.maxAffectedNodes = affectedCount;
      }
      return {
        query: queryText,
        seeds,
        affectedNodes: seeds.map((s) => `${s.path}:${s.name}`),
        affectedNodeCount: affectedCount,
        backend: "native-graph",
      };
    }

    // Fallback: hybrid doc_search in rulite-mcp + BFS k-hop traversal over rulite-sql edges table.
    const seeds: BlastRadiusHit[] = [];
    const nodeById = new Map(ingest.graph.nodes.map((n) => [n.id, n]));
    if (ingest.docHandle && queryText.trim().length > 0) {
      const searchRes = await this.execute("doc_search", {
        handle: ingest.docHandle,
        query: queryText,
        k: Math.max(1, Math.min(100, k)),
        mode: "hybrid",
      });
      const hits = Array.isArray(searchRes.hits) ? searchRes.hits : [];
      for (const raw of hits) {
        const h = raw as Record<string, unknown>;
        const id = String(h.id ?? "");
        const node = nodeById.get(id);
        if (node) {
          seeds.push({
            id: node.id,
            name: node.name,
            kind: node.kind,
            path: node.path,
            line: node.line,
            fanIn: node.fanIn,
            fanOut: node.fanOut,
          });
        }
      }
    }

    // Read edges from rulite-sql so traversal is verified through the MCP sidecar.
    const adj = new Map<string, Set<string>>();
    if (ingest.edgesTable) {
      const edgeRowsRes = await this.sqlQuery(
        `SELECT from_path, to_path FROM ${ingest.edgesTable}`,
      );
      const rows = Array.isArray(edgeRowsRes.rows) ? (edgeRowsRes.rows as unknown[][]) : [];
      for (const row of rows) {
        const from = String(row[0] ?? "");
        const to = String(row[1] ?? "");
        if (!adj.has(from)) adj.set(from, new Set());
        if (!adj.has(to)) adj.set(to, new Set());
        adj.get(from)!.add(to);
        adj.get(to)!.add(from);
      }
    }

    const visited = new Set<string>();
    const queue: Array<{ file: string; depth: number }> = [];
    for (const s of seeds) {
      if (!visited.has(s.path)) {
        visited.add(s.path);
        queue.push({ file: s.path, depth: 0 });
      }
    }
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.depth >= hops) continue;
      const neighbors = adj.get(current.file);
      if (!neighbors) continue;
      for (const next of neighbors) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push({ file: next, depth: current.depth + 1 });
        }
      }
    }

    const affectedNodes = [...visited].sort();
    const affectedCount = affectedNodes.length;
    if (affectedCount > this.maxAffectedNodes) {
      this.maxAffectedNodes = affectedCount;
    }

    return {
      query: queryText,
      seeds,
      affectedNodes,
      affectedNodeCount: affectedCount,
      backend: "rulite-doc-sql",
    };
  }

  async semanticSearch(queryText: string, k = 8): Promise<BlastRadiusHit[]> {
    const ingest = this.lastIngest;
    if (!ingest) {
      throw new RuliteMcpError("ingestTypeScriptRepo must be called before semanticSearch");
    }
    this.codegraphCalls += 1;
    const safeK = Math.max(1, Math.min(100, k));

    if (ingest.backend === "native-graph" && ingest.nativeHandle) {
      const res = await this.execute("vector_search", {
        handle: ingest.nativeHandle,
        query_text: queryText,
        k: safeK,
        metric: "cosine",
      });
      const neighbors = Array.isArray(res.neighbors) ? res.neighbors : [];
      return neighbors.map((raw) => {
        const n = raw as Record<string, unknown>;
        return {
          id: String(n.id ?? ""),
          name: String(n.name ?? ""),
          kind: String(n.kind ?? ""),
          path: String(n.path ?? ""),
          line: Number(n.line ?? 0),
          fanIn: Number(n.fan_in ?? 0),
          fanOut: Number(n.fan_out ?? 0),
        };
      });
    }

    if (!ingest.docHandle || !queryText.trim()) {
      return [];
    }
    const res = await this.execute("doc_search", {
      handle: ingest.docHandle,
      query: queryText,
      k: safeK,
      mode: "hybrid",
    });
    const hits = Array.isArray(res.hits) ? res.hits : [];
    const nodeById = new Map(ingest.graph.nodes.map((n) => [n.id, n]));
    const out: BlastRadiusHit[] = [];
    for (const raw of hits) {
      const h = raw as Record<string, unknown>;
      const node = nodeById.get(String(h.id ?? ""));
      if (node) {
        out.push({
          id: node.id,
          name: node.name,
          kind: node.kind,
          path: node.path,
          line: node.line,
          fanIn: node.fanIn,
          fanOut: node.fanOut,
        });
      }
    }
    return out;
  }

  detectBarrelCycles(): BarrelCycle[] {
    if (!this.lastIngest) {
      throw new RuliteMcpError("ingestTypeScriptRepo must be called before detectBarrelCycles");
    }
    return this.lastIngest.graph.barrelCycles;
  }

  detectRuntimeCycles(): BarrelCycle[] {
    if (!this.lastIngest) {
      throw new RuliteMcpError("ingestTypeScriptRepo must be called before detectRuntimeCycles");
    }
    return this.lastIngest.graph.runtimeCycles;
  }

  detectDeadExports(): DeadExport[] {
    if (!this.lastIngest) {
      throw new RuliteMcpError("ingestTypeScriptRepo must be called before detectDeadExports");
    }
    return this.lastIngest.graph.deadExports;
  }

  buildReceipt(policy: ReceiptPolicy): CodegraphReceipt {
    const ingest = this.lastIngest;
    const hubFanoutDelta = policy.hubFanoutDelta ?? 0;
    const extraPass = policy.extraGatePass ?? true;
    const passed =
      Boolean(ingest) &&
      this.codegraphCalls >= policy.minCodegraphCalls &&
      this.blastRadiusCalls >= 1 &&
      this.maxAffectedNodes <= policy.maxBlastRadiusNodes &&
      hubFanoutDelta <= 0 &&
      extraPass;

    return {
      schema_version: "1.0",
      project: policy.project,
      language: "typescript",
      mcp_binary_version: this.binaryVersion,
      ingested_nodes: ingest?.ingestedNodes ?? 0,
      ingested_edges: ingest?.ingestedEdges ?? 0,
      codegraph_calls: this.codegraphCalls,
      blast_radius_calls: this.blastRadiusCalls,
      lookup_calls: this.lookupCalls,
      max_affected_nodes: this.maxAffectedNodes,
      hub_fanout_delta: hubFanoutDelta,
      passed,
      timestamp: new Date().toISOString(),
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new RuliteMcpError("rulite-mcp client closed"));
      this.pending.delete(id);
    }
    this.rl.close();
    try {
      this.proc.stdin.end();
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          this.proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 1500);
      this.proc.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
    });
  }
}

export function writeCodegraphReceipt(receiptPath: string, receipt: CodegraphReceipt): void {
  const absPath = path.resolve(receiptPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
}
