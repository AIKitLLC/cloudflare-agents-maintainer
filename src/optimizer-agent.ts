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

import type { CodingWorkspaceTools, ToolResult } from "./workspace-tools.ts";

export interface OptimizerToolCall {
  tool:
    | "list_files"
    | "search_code"
    | "read_file"
    | "edit_file"
    | "create_file"
    | "delete_file"
    | "move_file"
    | "revert_file"
    | "git_diff_summary"
    | "graph_blast_radius"
    | "graph_lookup"
    | "semantic_search";
  args: Record<string, unknown>;
}

export interface OptimizerTurnPlan {
  calls: OptimizerToolCall[];
  finish?: boolean;
  summary?: string;
}

export interface DistilledLesson {
  lesson_id: string;
  problem_id: string;
  gate_id: string;
  scope: "project" | "lang" | "cross-framework";
  summary: string;
  subtree: string;
  timestamp: string;
}

export interface OptimizerRunOptions {
  taskId: string;
  targetSubtree: string;
  maxTurns?: number;
  cooldownMs?: number;
  planner: (turn: number, history: ToolResult[]) => Promise<OptimizerTurnPlan> | OptimizerTurnPlan;
  codegraphHooks?: {
    blastRadius: (query: string) => Promise<ToolResult>;
    lookup: (name: string) => Promise<ToolResult>;
    semanticSearch: (query: string) => Promise<ToolResult>;
  };
  nowMs?: () => number;
}

export interface OptimizerRunReport {
  taskId: string;
  targetSubtree: string;
  turnsExecuted: number;
  toolCallsExecuted: number;
  dedupHits: number;
  turn1BlastRadiusCalled: boolean;
  finished: boolean;
  skippedByCooldown: boolean;
  lessons: DistilledLesson[];
  history: ToolResult[];
}

/**
 * Autonomous batched JSON tool loop for `cloudflare/agents` maintenance:
 * - Enforces mandatory Turn-1 `graph_blast_radius` when codegraph hooks are active.
 * - Deduplicates repeated identical tool calls within a task (N+1 guard).
 * - Tracks per-package-subtree cooldown to avoid thrashing hot modules.
 * - Distills deterministic lessons (`LESSON-*` / `PROB-*`) after completion.
 */
export class CfAgentsCodeOptimizerAgent {
  private readonly tools: CodingWorkspaceTools;
  private readonly subtreeCooldowns = new Map<string, number>();

  constructor(tools: CodingWorkspaceTools) {
    this.tools = tools;
  }

  private async dispatchCall(
    call: OptimizerToolCall,
    hooks?: OptimizerRunOptions["codegraphHooks"],
  ): Promise<ToolResult> {
    const a = call.args;
    switch (call.tool) {
      case "list_files":
        return this.tools.listFiles(String(a.dir ?? "."), Number(a.maxEntries ?? 200));
      case "search_code":
        return this.tools.searchCode(String(a.pattern ?? ""), Number(a.maxHits ?? 50));
      case "read_file":
        return this.tools.readFile(String(a.path ?? ""), Number(a.startLine ?? 1), Number(a.endLine ?? 250));
      case "edit_file":
        return this.tools.editFile(String(a.path ?? ""), String(a.oldText ?? ""), String(a.newText ?? ""));
      case "create_file":
        return this.tools.createFile(String(a.path ?? ""), String(a.content ?? ""));
      case "delete_file":
        return this.tools.deleteFile(String(a.path ?? ""));
      case "move_file":
        return this.tools.moveFile(String(a.from ?? ""), String(a.to ?? ""));
      case "revert_file":
        return this.tools.revertFile(String(a.path ?? ""));
      case "git_diff_summary":
        return this.tools.gitDiffSummary();
      case "graph_blast_radius":
        return hooks
          ? hooks.blastRadius(String(a.query ?? ""))
          : { ok: false, output: "codegraph hooks inactive" };
      case "graph_lookup":
        return hooks
          ? hooks.lookup(String(a.name ?? ""))
          : { ok: false, output: "codegraph hooks inactive" };
      case "semantic_search":
        return hooks
          ? hooks.semanticSearch(String(a.query ?? ""))
          : { ok: false, output: "codegraph hooks inactive" };
      default:
        return { ok: false, output: `Unsupported tool '${String(call.tool)}'` };
    }
  }

  async run(options: OptimizerRunOptions): Promise<OptimizerRunReport> {
    const nowFn = options.nowMs ?? (() => Date.now());
    const now = nowFn();
    const cooldownMs = options.cooldownMs ?? 30 * 60 * 1000;
    const lastRun = this.subtreeCooldowns.get(options.targetSubtree);
    if (lastRun !== undefined && now - lastRun < cooldownMs) {
      return {
        taskId: options.taskId,
        targetSubtree: options.targetSubtree,
        turnsExecuted: 0,
        toolCallsExecuted: 0,
        dedupHits: 0,
        turn1BlastRadiusCalled: false,
        finished: false,
        skippedByCooldown: true,
        lessons: [],
        history: [{ ok: true, output: `Subtree '${options.targetSubtree}' is in cooldown` }],
      };
    }

    const maxTurns = Math.max(1, options.maxTurns ?? 6);
    const cache = new Map<string, ToolResult>();
    const history: ToolResult[] = [];
    let toolCallsExecuted = 0;
    let dedupHits = 0;
    let turn1BlastRadiusCalled = false;
    let finished = false;
    let turnsExecuted = 0;

    for (let turn = 1; turn <= maxTurns; turn += 1) {
      turnsExecuted = turn;
      const plan = await options.planner(turn, history);

      if (turn === 1 && options.codegraphHooks) {
        const hasBr = plan.calls.some((c) => c.tool === "graph_blast_radius");
        if (!hasBr) {
          const autoBr = await options.codegraphHooks.blastRadius(options.targetSubtree);
          history.push(autoBr);
          toolCallsExecuted += 1;
          turn1BlastRadiusCalled = true;
        }
      }

      for (const call of plan.calls) {
        const key = `${call.tool}::${JSON.stringify(call.args)}`;
        if (call.tool === "graph_blast_radius" && turn === 1) {
          turn1BlastRadiusCalled = true;
        }
        const isReadOnly =
          call.tool === "list_files" ||
          call.tool === "search_code" ||
          call.tool === "read_file" ||
          call.tool === "graph_blast_radius" ||
          call.tool === "graph_lookup" ||
          call.tool === "semantic_search";
        if (isReadOnly && cache.has(key)) {
          dedupHits += 1;
          continue;
        }
        const result = await this.dispatchCall(call, options.codegraphHooks);
        if (isReadOnly) cache.set(key, result);
        history.push(result);
        toolCallsExecuted += 1;
      }

      if (plan.finish) {
        finished = true;
        break;
      }
    }

    this.subtreeCooldowns.set(options.targetSubtree, nowFn());

    const lessons: DistilledLesson[] = [];
    const hadGuardReject = history.some(
      (h) => !h.ok && (h.output.includes("HIBERNATION GUARD") || h.output.includes("BARREL/CYCLE GUARD")),
    );
    if (hadGuardReject) {
      lessons.push({
        lesson_id: "LESSON-CF-HIBERNATION-AND-BARREL-GUARD",
        problem_id: "PROB-ALL-PERSISTENCE-ASYMMETRY",
        gate_id: "GATE-CUSTOM-CF-HIBERNATION-SYMMETRY",
        scope: "cross-framework",
        summary: `Guarded ${options.targetSubtree} edit against eager constructor message read or barrel cycle regression.`,
        subtree: options.targetSubtree,
        timestamp: new Date(nowFn()).toISOString(),
      });
    }

    return {
      taskId: options.taskId,
      targetSubtree: options.targetSubtree,
      turnsExecuted,
      toolCallsExecuted,
      dedupHits,
      turn1BlastRadiusCalled,
      finished,
      skippedByCooldown: false,
      lessons,
      history,
    };
  }
}
