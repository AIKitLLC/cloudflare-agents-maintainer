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
  RulCodegraphClient,
  detectRuntimeDrift,
  extractTsCodeGraph,
  loadRuntimeManifest,
  resolveRuliteBinaryPath,
  runSelfRebuildLoop,
  scrubEnvironment,
  stripCommentsPreservingLines,
} from "../src/index.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("stripCommentsPreservingLines preserves line count and ignores commented imports", () => {
  const input = [
    "// import { Ghost } from './ghost.ts';",
    "/* export * from './dead.ts';",
    "   still comment */",
    "export const live = 'https://example.com//not-comment';",
  ].join("\n");
  const stripped = stripCommentsPreservingLines(input);
  assert.equal(stripped.split("\n").length, input.split("\n").length);
  assert.equal(stripped.includes("Ghost"), false);
  assert.equal(stripped.includes("dead.ts"), false);
  assert.equal(stripped.includes("https://example.com//not-comment"), true);
});

test("scrubEnvironment removes secret env vars and preserves safe vars", () => {
  const clean = scrubEnvironment({
    PATH: "/usr/bin",
    HOME: "/home/test",
    GITHUB_TOKEN: ["tok", "placeholder"].join("-"),
    DEEPSEEK_API_KEY: ["ds", "placeholder"].join("-"),
    DB_PASSWORD: ["pw", "placeholder"].join("-"),
    SAFE_MODE: "1",
  });
  assert.equal(clean.PATH, "/usr/bin");
  assert.equal(clean.SAFE_MODE, "1");
  assert.equal("GITHUB_TOKEN" in clean, false);
  assert.equal("DEEPSEEK_API_KEY" in clean, false);
  assert.equal("DB_PASSWORD" in clean, false);
});

test("extractTsCodeGraph detects barrel cycles and dead exports", () => {
  const dir = makeTempDir("cf-cg-cycle-");
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "src/index.ts"),
      "export { helperA } from './a.ts';\nexport { helperB } from './b.ts';\n",
    );
    fs.writeFileSync(
      path.join(dir, "src/a.ts"),
      "import { helperB } from './index.ts';\nexport function helperA() { return helperB; }\nexport function unusedExport() { return 42; }\n",
    );
    fs.writeFileSync(path.join(dir, "src/b.ts"), "export const helperB = 7;\n");

    const graph = extractTsCodeGraph(dir);
    assert.ok(graph.barrelCycles.length >= 1);
    assert.ok(graph.deadExports.some((d) => d.name === "unusedExport"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("self-rebuild loop handles UNBUILT -> UP_TO_DATE -> PATCHED -> gen N+1 -> rollback", () => {
  const dir = makeTempDir("cf-rebuild-");
  const forkDir = path.join(dir, "fork");
  const manifestPath = path.join(dir, "runtime-manifest.json");
  try {
    fs.mkdirSync(path.join(forkDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(forkDir, "src/agent.ts"), "export const v = 1;\n");

    const init = loadRuntimeManifest(manifestPath, "cloudflare-agents", "cloudflare-agents-runtime");
    assert.equal(detectRuntimeDrift(forkDir, ["src"], init).reason, "UNBUILT_GENERATION_0");

    const rep1 = runSelfRebuildLoop({
      project: "cloudflare-agents",
      runtimeName: "cloudflare-agents-runtime",
      forkDir,
      manifestPath,
      watchedPaths: ["src"],
      buildForkRuntimeCmd: "echo ok",
      runner: () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
      verifyGates: () => ({ passed: true, failedGates: [] }),
    });
    assert.equal(rep1.generationAfter, 1);
    assert.equal(rep1.status, "ready");
    assert.equal(detectRuntimeDrift(forkDir, ["src"], rep1.manifest).reason, "UP_TO_DATE");

    let runIdx = 0;
    fs.writeFileSync(path.join(forkDir, "src/agent.ts"), "export const v = 2;\n");
    const rep2 = runSelfRebuildLoop({
      project: "cloudflare-agents",
      runtimeName: "cloudflare-agents-runtime",
      forkDir,
      manifestPath,
      watchedPaths: ["src"],
      buildForkRuntimeCmd: "echo ok",
      runner: () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
      verifyGates: () => {
        runIdx += 1;
        if (runIdx === 1) {
          fs.writeFileSync(path.join(forkDir, "src/agent.ts"), "export const v = 3;\n");
          return { passed: true, failedGates: [], modifiedForkTree: true };
        }
        return { passed: true, failedGates: [] };
      },
      maxGenerations: 3,
    });
    assert.equal(rep2.generationAfter, 3);
    assert.equal(rep2.steps.length, 2);

    fs.writeFileSync(path.join(forkDir, "src/agent.ts"), "export const broken = true;\n");
    const rep3 = runSelfRebuildLoop({
      project: "cloudflare-agents",
      runtimeName: "cloudflare-agents-runtime",
      forkDir,
      manifestPath,
      watchedPaths: ["src"],
      buildForkRuntimeCmd: "echo ok",
      runner: () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
      verifyGates: () => ({ passed: false, failedGates: ["GATE-DOGFOOD-SELFHOST"] }),
      rollbackOnGateFailure: true,
    });
    assert.equal(rep3.rolledBack, true);
    assert.equal(rep3.status, "rolled-back");
    assert.equal(rep3.generationAfter, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("live rulite-mcp client runs native lang='ts' ingest, lookup, blastRadius, and semanticSearch", async (t) => {
  const bin = resolveRuliteBinaryPath();
  if (!bin) {
    t.skip("rulite-mcp binary not installed in this environment");
    return;
  }
  const dir = makeTempDir("cf-cg-live-");
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "src/state.ts"),
      "export interface AgentState { count: number; }\nexport function hydrateState(s: AgentState): AgentState { return { ...s }; }\n",
    );
    fs.writeFileSync(
      path.join(dir, "src/runner.ts"),
      "import { hydrateState } from './state.ts';\nimport type { AgentState } from './state.ts';\nexport function runTurn(s: AgentState): AgentState { return hydrateState({ count: s.count + 1 }); }\n",
    );
    const client = await RulCodegraphClient.start({ binaryPath: bin, timeoutMs: 15_000 });
    try {
      const ingest = await client.ingestTypeScriptRepo(dir);
      assert.equal(ingest.backend, "native-graph");
      const hits = await client.lookupSymbols("runTurn", false);
      assert.ok(hits.length >= 1);
      const br = await client.blastRadius("hydrateState runTurn", 5, 2);
      assert.ok(br.affectedNodeCount >= 1);
      const sem = await client.semanticSearch("hydrate state", 5);
      assert.ok(Array.isArray(sem));
      const receipt = client.buildReceipt({
        project: "cloudflare-agents",
        maxBlastRadiusNodes: 50,
        minCodegraphCalls: 2,
      });
      assert.equal(receipt.passed, true);
    } finally {
      await client.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
