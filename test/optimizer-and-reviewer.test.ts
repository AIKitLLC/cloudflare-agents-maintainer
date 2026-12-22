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

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  CUSTOM_BLOCKING_GATES,
  EXTENDED_BLOCKING_GATES,
  FORK_REPO,
  UPSTREAM_REPO,
  VITAL_GATES,
  evaluateForkPrAutoMerge,
} from "../src/fork-pr-reviewer.ts";
import {
  CF_AGENTS_ANTI_PATTERNS,
  CfAgentsCodeOptimizerAgent,
  DEFAULT_MAX_STAGNANT_ATTEMPTS,
  buildCfAgentsSystemPrefix,
} from "../src/optimizer-agent.ts";
import { CodingWorkspaceTools } from "../src/workspace-tools.ts";

function allPassingGates(): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const g of [...VITAL_GATES, ...EXTENDED_BLOCKING_GATES, ...CUSTOM_BLOCKING_GATES]) {
    out[g] = true;
  }
  return out;
}

test("CfAgentsCodeOptimizerAgent enforces Turn-1 blast radius, dedup, cooldown, and lesson distillation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-opt-"));
  try {
    fs.mkdirSync(path.join(dir, "packages/agents/src"), { recursive: true });
    const tools = new CodingWorkspaceTools(dir, { allowedPackagePrefix: "packages/agents/src" });
    const agent = new CfAgentsCodeOptimizerAgent(tools);

    let clock = 1_000_000;
    const report = await agent.run({
      taskId: "opt-1",
      targetSubtree: "packages/agents/src",
      nowMs: () => clock,
      codegraphHooks: {
        blastRadius: async (q) => ({ ok: true, output: `br:${q}` }),
        lookup: async (n) => ({ ok: true, output: `lookup:${n}` }),
        semanticSearch: async (q) => ({ ok: true, output: `sem:${q}` }),
      },
      planner: (turn) => {
        if (turn === 1) {
          return {
            calls: [
              { tool: "list_files", args: { dir: "packages/agents/src" } },
              { tool: "list_files", args: { dir: "packages/agents/src" } },
              {
                tool: "create_file",
                args: {
                  path: "packages/agents/src/leaky-agent.ts",
                  content: "export class LeakyAgent extends Agent { constructor() { super(); return this.messages.length; } }",
                },
              },
            ],
            finish: true,
          };
        }
        return { calls: [], finish: true };
      },
    });

    assert.equal(report.turn1BlastRadiusCalled, true);
    assert.equal(report.dedupHits, 1);
    assert.equal(report.finished, true);
    assert.ok(report.lessons.length === 1);

    // Second run within cooldown window is skipped cleanly
    clock += 60_000;
    const cooled = await agent.run({
      taskId: "opt-2",
      targetSubtree: "packages/agents/src",
      nowMs: () => clock,
      planner: () => ({ calls: [], finish: true }),
    });
    assert.equal(cooled.skippedByCooldown, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("evaluateForkPrAutoMerge allows 100% green fork auto/arcade-* PR and blocks upstream or missing gates", () => {
  const green = evaluateForkPrAutoMerge({
    targetRepo: FORK_REPO,
    headBranch: "auto/arcade-break-cycle",
    isSameRepo: true,
    changedFiles: 3,
    changedLines: 80,
    gateResults: allPassingGates(),
  });
  assert.equal(green.eligibleForAutoMerge, true);
  assert.equal(green.vitalPassRate, 1);
  assert.equal(green.upstreamBlocked, false);

  const upstream = evaluateForkPrAutoMerge({
    targetRepo: UPSTREAM_REPO,
    headBranch: "auto/arcade-break-cycle",
    isSameRepo: true,
    changedFiles: 2,
    changedLines: 20,
    gateResults: allPassingGates(),
  });
  assert.equal(upstream.eligibleForAutoMerge, false);
  assert.equal(upstream.upstreamBlocked, true);

  const badGate = allPassingGates();
  badGate["GATE-CUSTOM-CF-HIBERNATION-SYMMETRY"] = false;
  const blocked = evaluateForkPrAutoMerge({
    targetRepo: FORK_REPO,
    headBranch: "auto/fix-hibernation",
    isSameRepo: true,
    changedFiles: 2,
    changedLines: 20,
    gateResults: badGate,
  });
  assert.equal(blocked.eligibleForAutoMerge, false);
  assert.ok(blocked.missingOrFailedGates.includes("GATE-CUSTOM-CF-HIBERNATION-SYMMETRY"));
  assert.equal(FORK_REPO, "AIKitLLC/agents");
});

test("CfAgentsCodeOptimizerAgent enforces AP-01..AP-05 prefix, stagnation early-stop, and target rotation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-opt-stag-"));
  try {
    fs.mkdirSync(path.join(dir, "packages/agents/src/chat"), { recursive: true });
    fs.mkdirSync(path.join(dir, "packages/agents/src/streams"), { recursive: true });
    const tools = new CodingWorkspaceTools(dir, { allowedPackagePrefix: "packages/agents/src" });
    const agent = new CfAgentsCodeOptimizerAgent(tools);

    const prefix = buildCfAgentsSystemPrefix(FORK_REPO);
    assert.equal(CF_AGENTS_ANTI_PATTERNS.length, 5);
    for (const ap of CF_AGENTS_ANTI_PATTERNS) {
      assert.ok(prefix.includes(ap.slice(0, 5)));
    }
    assert.equal(DEFAULT_MAX_STAGNANT_ATTEMPTS, 3);

    const report = await agent.run({
      taskId: "opt-stag-1",
      mode: "arcade-improve",
      targetSubtree: "packages/agents/src/chat",
      targets: ["packages/agents/src/chat", "packages/agents/src/streams"],
      maxTurns: 6,
      maxStagnantAttempts: 3,
      planner: (_turn, _history, ctx) => {
        if (ctx.activeSubtree.endsWith("/chat")) {
          // Simulate 3 stagnant non-improving attempts -> must early-stop & rotate!
          return { calls: [], improved: false };
        }
        return { calls: [], improved: true, finish: true, summary: "streams improved" };
      },
    });

    assert.equal(report.stoppedByStagnation, true);
    assert.deepEqual(report.targetsAttempted, [
      "packages/agents/src/chat",
      "packages/agents/src/streams",
    ]);
    assert.deepEqual(report.rotatedTargets, ["packages/agents/src/streams"]);
    assert.equal(report.diagnoses[0].stoppedByStagnation, true);
    assert.equal(report.diagnoses[0].turnsExecuted, 3);
    assert.equal(report.diagnoses[1].improved, true);
    assert.equal(report.finished, true);
    assert.ok(report.lessons.some((l) => l.lesson_id === "LESSON-CF-STAGNATION-ROTATION"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
