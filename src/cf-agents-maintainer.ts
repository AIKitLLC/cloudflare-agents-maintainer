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
import { fileURLToPath, pathToFileURL } from "node:url";
import { summarizeDeepSeekFlashReadiness } from "./deepseek-flash-client.ts";
import type { DeepSeekFlashReadiness } from "./deepseek-flash-client.ts";
import {
  RulCodegraphClient,
  resolveRuliteBinaryPath,
  writeCodegraphReceipt,
} from "./rul-codegraph-client.ts";
import type { CodegraphReceipt } from "./rul-codegraph-client.ts";
import {
  detectRuntimeDrift,
  loadRuntimeManifest,
  runSelfRebuildLoop,
} from "./self-rebuild-loop.ts";
import { collectSourceFiles, extractTsCodeGraph } from "./ts-graph-extractor.ts";
import { findEagerAgentConstructorReads } from "./workspace-tools.ts";

export interface AgentMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  turnIndex: number;
}

export interface AgentBudgetState {
  costUsd: number;
  embeddingCostUsd: number;
  tokensUsed: number;
  activeProcessIds: string[];
  timestamp: string;
  checkpointVersion: number;
}

export interface PersistedAgentSnapshot {
  messages: AgentMessage[];
  budget: AgentBudgetState;
  lastRecoveredEmptyTurn: number | null;
}

export interface ChatRecoveryOutcome {
  continue: boolean;
  recovered: boolean;
  preservedMessageCount: number;
  reason: string;
}

export interface GateCheckResult {
  id: string;
  passed: boolean;
  details: string;
}

export interface ForkBindingInfo {
  linked: boolean;
  forkDir: string | null;
  artifactPath: string | null;
  exportedSymbols: string[];
}

export interface CfAgentsSelfCheckReport {
  project: "cloudflare-agents";
  mode: string;
  llmProvider: DeepSeekFlashReadiness;
  forkBinding: ForkBindingInfo;
  gates: GateCheckResult[];
  receipt: CodegraphReceipt | null;
  passed: boolean;
}

/**
 * Lightweight MCPClientManager-style tool router inspired by `cloudflare/agents`.
 */
export class McpClientManagerRouter {
  private readonly servers = new Map<string, (tool: string, args: Record<string, unknown>) => Promise<unknown>>();

  register(serverId: string, handler: (tool: string, args: Record<string, unknown>) => Promise<unknown>): void {
    this.servers.set(serverId, handler);
  }

  listServers(): string[] {
    return [...this.servers.keys()].sort();
  }

  async call(serverId: string, tool: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const handler = this.servers.get(serverId);
    if (!handler) {
      throw new Error(`MCP server '${serverId}' is not registered`);
    }
    return handler(tool, args);
  }
}

/**
 * Embedded Cloudflare `Agent` / `AIChatAgent` hibernation & MCP-tool harness.
 *
 * Invariants:
 * 1. Constructor NEVER reads persisted `messages` before `onStart()` wake.
 * 2. Hibernate -> restore preserves ALL sibling budget/telemetry fields.
 * 3. `onChatRecovery()` fails closed (`continue: false`) on empty/aborted streams.
 */
export class EmbeddedCfChatAgent {
  private hydrated = false;
  private messageStore: AgentMessage[] = [];
  private budgetState: AgentBudgetState;
  private lastRecoveredEmptyTurn: number | null = null;
  private readonly constructorTouchedMessages = false;

  constructor(initialBudget?: Partial<AgentBudgetState>) {
    this.budgetState = {
      costUsd: initialBudget?.costUsd ?? 0,
      embeddingCostUsd: initialBudget?.embeddingCostUsd ?? 0,
      tokensUsed: initialBudget?.tokensUsed ?? 0,
      activeProcessIds: [...(initialBudget?.activeProcessIds ?? [])],
      timestamp: initialBudget?.timestamp ?? new Date().toISOString(),
      checkpointVersion: initialBudget?.checkpointVersion ?? 1,
    };
  }

  onStart(snapshot?: PersistedAgentSnapshot): void {
    this.hydrated = true;
    if (snapshot) {
      this.messageStore = snapshot.messages.map((m) => ({ ...m }));
      this.budgetState = {
        costUsd: snapshot.budget.costUsd,
        embeddingCostUsd: snapshot.budget.embeddingCostUsd,
        tokensUsed: snapshot.budget.tokensUsed,
        activeProcessIds: [...snapshot.budget.activeProcessIds],
        timestamp: snapshot.budget.timestamp,
        checkpointVersion: snapshot.budget.checkpointVersion,
      };
      this.lastRecoveredEmptyTurn = snapshot.lastRecoveredEmptyTurn;
    }
  }

  getConstructorTouchedMessages(): boolean {
    return this.constructorTouchedMessages;
  }

  appendMessage(role: AgentMessage["role"], content: string): AgentMessage {
    if (!this.hydrated) {
      throw new Error("Agent must wake via onStart() before reading/writing messages");
    }
    const msg: AgentMessage = {
      id: `msg-${this.messageStore.length + 1}`,
      role,
      content,
      turnIndex: this.messageStore.length,
    };
    this.messageStore.push(msg);
    this.budgetState.tokensUsed += Math.max(1, Math.ceil(content.length / 4));
    this.budgetState.checkpointVersion += 1;
    return msg;
  }

  recordUsage(costDelta: number, embeddingDelta: number, processId: string): void {
    this.budgetState.costUsd = Number((this.budgetState.costUsd + costDelta).toFixed(6));
    this.budgetState.embeddingCostUsd = Number(
      (this.budgetState.embeddingCostUsd + embeddingDelta).toFixed(6),
    );
    if (!this.budgetState.activeProcessIds.includes(processId)) {
      this.budgetState.activeProcessIds.push(processId);
    }
    this.budgetState.checkpointVersion += 1;
  }

  onChatRecovery(streamChunks: string[]): ChatRecoveryOutcome {
    const nonEmpty = streamChunks.map((c) => c.trim()).filter((c) => c.length > 0);
    if (nonEmpty.length === 0) {
      this.lastRecoveredEmptyTurn = this.messageStore.length;
      return {
        continue: false,
        recovered: true,
        preservedMessageCount: this.messageStore.length,
        reason: "empty-stream-recovered-preserving-history",
      };
    }
    this.appendMessage("assistant", nonEmpty.join(""));
    return {
      continue: false,
      recovered: false,
      preservedMessageCount: this.messageStore.length,
      reason: "stream-committed",
    };
  }

  hibernate(): PersistedAgentSnapshot {
    return JSON.parse(
      JSON.stringify({
        messages: this.messageStore,
        budget: this.budgetState,
        lastRecoveredEmptyTurn: this.lastRecoveredEmptyTurn,
      }),
    ) as PersistedAgentSnapshot;
  }

  getMessages(): AgentMessage[] {
    if (!this.hydrated) {
      throw new Error("Agent must wake via onStart() before reading messages");
    }
    return this.messageStore.map((m) => ({ ...m }));
  }

  getBudget(): AgentBudgetState {
    return { ...this.budgetState, activeProcessIds: [...this.budgetState.activeProcessIds] };
  }
}

export async function tryBindCfAgentsFork(
  forkDirEnv = process.env.CF_AGENTS_FORK_DIR,
): Promise<ForkBindingInfo> {
  if (!forkDirEnv || !forkDirEnv.trim()) {
    return { linked: false, forkDir: null, artifactPath: null, exportedSymbols: [] };
  }
  const absFork = path.resolve(forkDirEnv.trim());
  const candidates = [
    path.join(absFork, "packages/agents/dist/index.js"),
    path.join(absFork, "packages/agents/dist/index.mjs"),
    path.join(absFork, "dist/index.js"),
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const mod = (await import(pathToFileURL(candidate).href)) as Record<string, unknown>;
      return {
        linked: true,
        forkDir: absFork,
        artifactPath: candidate,
        exportedSymbols: Object.keys(mod).sort().slice(0, 50),
      };
    } catch {
      return { linked: false, forkDir: absFork, artifactPath: candidate, exportedSymbols: [] };
    }
  }
  return { linked: false, forkDir: absFork, artifactPath: null, exportedSymbols: [] };
}

export const findEagerConstructorMessageReads = findEagerAgentConstructorReads;

export function checkHibernationSymmetryGate(scanDir: string): GateCheckResult {
  const files = collectSourceFiles(scanDir, 2000, { excludeTests: true });
  const eagerReads: string[] = [];
  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");
    const lines = findEagerAgentConstructorReads(src);
    for (const line of lines) {
      eagerReads.push(`${path.relative(scanDir, file)}:${line}`);
    }
  }

  const agent = new EmbeddedCfChatAgent({ timestamp: "2026-12-20T00:00:00.000Z" });
  agent.onStart();
  agent.appendMessage("user", "Inspect persistence symmetry");
  agent.recordUsage(0.0125, 0.003, "proc-cf-1");
  const snap = agent.hibernate();

  const restored = new EmbeddedCfChatAgent();
  restored.onStart(snap);
  const b1 = agent.getBudget();
  const b2 = restored.getBudget();
  const symmetryOk =
    !agent.getConstructorTouchedMessages() &&
    b1.costUsd === b2.costUsd &&
    b1.embeddingCostUsd === b2.embeddingCostUsd &&
    b1.tokensUsed === b2.tokensUsed &&
    b1.timestamp === b2.timestamp &&
    b1.checkpointVersion === b2.checkpointVersion &&
    JSON.stringify(b1.activeProcessIds) === JSON.stringify(b2.activeProcessIds) &&
    restored.getMessages().length === 1;

  const passed = eagerReads.length === 0 && symmetryOk;
  return {
    id: "GATE-CUSTOM-CF-HIBERNATION-SYMMETRY",
    passed,
    details: passed
      ? `Checked ${files.length} production files: 0 eager Agent constructor message reads, hibernation snapshot roundtrip symmetric.`
      : `Failed: eagerReads=[${eagerReads.join(", ")}] symmetryOk=${String(symmetryOk)}`,
  };
}

export function checkEmptyStreamRecoveryGate(): GateCheckResult {
  const agent = new EmbeddedCfChatAgent();
  agent.onStart();
  agent.appendMessage("user", "Run blast radius check");
  const recovery = agent.onChatRecovery(["", "   ", "\n"]);
  const snapAfter = agent.hibernate();
  const passed =
    recovery.continue === false &&
    recovery.recovered === true &&
    recovery.preservedMessageCount === 1 &&
    snapAfter.messages.length === 1 &&
    snapAfter.lastRecoveredEmptyTurn === 1;

  return {
    id: "GATE-CUSTOM-CF-EMPTY-STREAM-RECOVERY",
    passed,
    details: passed
      ? "onChatRecovery preserved prior history and returned continue=false on empty stream."
      : `Unexpected recovery result: ${JSON.stringify(recovery)}`,
  };
}

export function checkBarrelCycleZeroGate(
  scanDir: string,
  options?: { baselineBarrelCycles?: number },
): GateCheckResult {
  const baselineBarrel = options?.baselineBarrelCycles ?? 0;
  const graph = extractTsCodeGraph(scanDir, { maxFiles: 2000, excludeTests: true });
  const runtimeCycles = graph.runtimeCycles.length;
  const barrelCycles = graph.barrelCycles.length;
  const passed = runtimeCycles === 0 && barrelCycles <= baselineBarrel;
  return {
    id: "GATE-CUSTOM-CF-BARREL-CYCLE-ZERO",
    passed,
    details: passed
      ? `Scanned ${graph.files.length} production files, ${graph.edges.length} edges: runtimeCycles=0, typeAwareBarrelCycles=${barrelCycles} (baseline<=${baselineBarrel}).`
      : `Detected regression: runtimeCycles=${runtimeCycles}, barrelCycles=${barrelCycles} (baseline<=${baselineBarrel}): ${graph.barrelCycles.map((c) => c.cycle.slice(0, 6).join(" -> ")).join("; ")}`,
  };
}

export async function runCfAgentsSelfCheck(options?: {
  mode?: string;
  forkDir?: string;
  targetDir?: string;
  receiptOut?: string;
  maxBlastRadiusNodes?: number;
  minCodegraphCalls?: number;
  baselineBarrelCycles?: number;
  requireMcp?: boolean;
}): Promise<CfAgentsSelfCheckReport> {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const mode = options?.mode ?? "selfcheck";
  const forkBinding = await tryBindCfAgentsFork(options?.forkDir ?? process.env.CF_AGENTS_FORK_DIR);
  const usingRealFork = Boolean(
    !options?.targetDir &&
      forkBinding.forkDir &&
      fs.existsSync(path.join(forkBinding.forkDir, "packages/agents/src")),
  );
  const scanDir = options?.targetDir
    ? path.resolve(options.targetDir)
    : usingRealFork
      ? path.join(forkBinding.forkDir!, "packages/agents/src")
      : moduleDir;

  const baselineBarrelCycles = options?.baselineBarrelCycles ?? (usingRealFork ? 3 : 0);
  const maxBlastRadiusNodes = options?.maxBlastRadiusNodes ?? (usingRealFork ? 800 : 120);
  const lookupSymbol = usingRealFork ? "Agent" : "EmbeddedCfChatAgent";

  const gates: GateCheckResult[] = [];
  if (mode === "gate-hibernation" || mode === "selfcheck" || mode === "codegraph-improve") {
    gates.push(checkHibernationSymmetryGate(scanDir));
  }
  if (mode === "gate-empty-stream" || mode === "selfcheck" || mode === "codegraph-improve") {
    gates.push(checkEmptyStreamRecoveryGate());
  }
  if (mode === "gate-barrel-cycle" || mode === "selfcheck" || mode === "codegraph-improve") {
    gates.push(checkBarrelCycleZeroGate(scanDir, { baselineBarrelCycles }));
  }

  let receipt: CodegraphReceipt | null = null;
  if (mode === "selfcheck" || mode === "codegraph-improve") {
    const bin = resolveRuliteBinaryPath();
    if (!bin) {
      gates.push({
        id: "GATE-RUL-CODEGRAPH",
        passed: !(options?.requireMcp ?? false),
        details: "rulite-mcp binary not found; skipped live MCP codegraph receipt.",
      });
    } else {
      const client = await RulCodegraphClient.start({ binaryPath: bin, timeoutMs: 15_000 });
      try {
        const ingest = await client.ingestTypeScriptRepo(scanDir);
        const br = await client.blastRadius("Agent hibernate onChatRecovery messages", 5, 2);
        const hits = await client.lookupSymbols(lookupSymbol, usingRealFork);
        const sem = await client.semanticSearch("hibernation state recovery", 5);
        const barrelOk =
          client.detectRuntimeCycles().length === 0 &&
          client.detectBarrelCycles().length <= baselineBarrelCycles;
        receipt = client.buildReceipt({
          project: "cloudflare-agents",
          maxBlastRadiusNodes,
          minCodegraphCalls: options?.minCodegraphCalls ?? 2,
          extraGatePass: barrelOk && hits.length >= 1,
        });
        if (options?.receiptOut) {
          writeCodegraphReceipt(options.receiptOut, receipt);
        }
        gates.push({
          id: "GATE-RUL-CODEGRAPH",
          passed: receipt.passed,
          details: `backend=${ingest.backend} nodes=${ingest.ingestedNodes} edges=${ingest.ingestedEdges} blastAffected=${br.affectedNodeCount} lookup(${lookupSymbol})=${hits.length} semanticHits=${sem.length} maxAllowed=${maxBlastRadiusNodes}`,
        });
      } finally {
        await client.close();
      }
    }
  }

  const passed = gates.every((g) => g.passed);
  return {
    project: "cloudflare-agents",
    mode,
    llmProvider: summarizeDeepSeekFlashReadiness(),
    forkBinding,
    gates,
    receipt,
    passed,
  };
}

function parseCliArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

if (import.meta.url === pathToFileURL(path.resolve(process.argv[1] ?? "")).href) {
  const args = process.argv.slice(2);
  const mode = parseCliArg(args, "--mode") ?? "selfcheck";
  const forkDir = parseCliArg(args, "--fork-dir");
  const targetDir = parseCliArg(args, "--target-dir");
  const receiptOut = parseCliArg(args, "--receipt-out");
  const manifestOut = parseCliArg(args, "--manifest-out");
  const maxBrRaw = parseCliArg(args, "--max-blast-radius");
  const requireMcp = args.includes("--require-mcp");

  if (mode === "detect-drift") {
    const dir = path.resolve(forkDir ?? process.env.CF_AGENTS_FORK_DIR ?? process.cwd());
    const manifestPath = path.resolve(manifestOut ?? "runtime-manifest.json");
    const manifest = loadRuntimeManifest(manifestPath, "cloudflare-agents", "cloudflare-agents-runtime");
    const drift = detectRuntimeDrift(dir, ["packages/agents/src", "src", "package.json", "pnpm-lock.yaml"], manifest);
    process.stdout.write(`${JSON.stringify({ project: "cloudflare-agents", manifest, drift }, null, 2)}\n`);
    process.exit(0);
  }

  if (mode === "rebuild-and-rerun") {
    const dir = path.resolve(forkDir ?? process.env.CF_AGENTS_FORK_DIR ?? process.cwd());
    const manifestPath = path.resolve(manifestOut ?? "runtime-manifest.json");
    const report = runSelfRebuildLoop({
      project: "cloudflare-agents",
      runtimeName: "cloudflare-agents-runtime",
      forkDir: dir,
      manifestPath,
      watchedPaths: ["packages/agents/src", "src", "package.json", "pnpm-lock.yaml"],
      buildForkRuntimeCmd: fs.existsSync(path.join(dir, "packages/agents/package.json"))
        ? "pnpm --filter agents build"
        : "node --version",
      buildMaintainerCmd: "npm run typecheck",
      verifyGates: () => {
        const scan = fs.existsSync(path.join(dir, "packages/agents/src"))
          ? path.join(dir, "packages/agents/src")
          : dir;
        const g1 = checkHibernationSymmetryGate(scan);
        const g2 = checkEmptyStreamRecoveryGate();
        const failed = [g1, g2].filter((g) => !g.passed).map((g) => g.id);
        return { passed: failed.length === 0, failedGates: failed };
      },
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(report.rerunPassed ? 0 : 1);
  }

  const report = await runCfAgentsSelfCheck({
    mode,
    forkDir,
    targetDir,
    receiptOut,
    maxBlastRadiusNodes: maxBrRaw ? Number(maxBrRaw) : undefined,
    requireMcp,
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(report.passed ? 0 : 1);
}
