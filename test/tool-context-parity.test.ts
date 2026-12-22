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
import { FORK_REPO, SELF_REPO, UPSTREAM_REPO } from "../src/fork-pr-reviewer.ts";
import {
  CF_AGENTS_ANTI_PATTERNS,
  CfAgentsCodeOptimizerAgent,
  DEFAULT_MAX_STAGNANT_ATTEMPTS,
  DISPATCHED_TOOL_NAMES,
  TOOL_SCHEMAS,
  buildCfAgentsSystemPrefix,
} from "../src/optimizer-agent.ts";
import { CodingWorkspaceTools } from "../src/workspace-tools.ts";

test("static prompt declared tools and arg keys match dispatcher 1:1", () => {
  const prompt = buildCfAgentsSystemPrefix(FORK_REPO);
  const srcText = fs.readFileSync(
    path.resolve("src/optimizer-agent.ts"),
    "utf8",
  );

  // Parse tool lines directly from the rendered prompt: - `tool_name` {...} — desc
  const promptTools = new Map<string, string[]>();
  const lineRegex = /^- `([a-z_]+)` (\{[^}]*\}) — /gm;
  let m: RegExpExecArray | null;
  while ((m = lineRegex.exec(prompt)) !== null) {
    const schemaObj = JSON.parse(m[2]) as Record<string, string>;
    promptTools.set(m[1], Object.keys(schemaObj).sort());
  }

  // Parse case labels inside dispatchCall()
  const dispatchStart = srcText.indexOf("private async dispatchCall(");
  const dispatchEnd = srcText.indexOf("async run(options:", dispatchStart);
  const dispatchBody = srcText.slice(dispatchStart, dispatchEnd);
  const caseTools = [...dispatchBody.matchAll(/case "([a-z_]+)":/g)].map((c) => c[1]);

  assert.deepEqual([...promptTools.keys()].sort(), [...DISPATCHED_TOOL_NAMES].sort());
  assert.deepEqual(caseTools.sort(), [...DISPATCHED_TOOL_NAMES].sort());

  // Verify exact argument keys match TOOL_SCHEMAS and appear as a.<key> in dispatcher body
  for (const schema of TOOL_SCHEMAS) {
    const declaredKeys = promptTools.get(schema.name);
    assert.deepEqual(declaredKeys, [...schema.args].sort(), `arg mismatch for ${schema.name}`);
    for (const argKey of schema.args) {
      assert.ok(
        dispatchBody.includes(`a.${argKey}`),
        `dispatcher does not read arg a.${argKey} for tool ${schema.name}`,
      );
    }
  }
});

test("static system prompt is strictly immutable and contains accurate repo context", () => {
  const p1 = buildCfAgentsSystemPrefix(FORK_REPO);
  const p2 = buildCfAgentsSystemPrefix(FORK_REPO);
  assert.equal(p1, p2);
  assert.equal(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(p1), false);
  assert.ok(p1.includes(`upstream_repo: ${UPSTREAM_REPO} (READ-ONLY, upstream_automation: false)`));
  assert.ok(p1.includes(`fork_repo: ${FORK_REPO}`));
  assert.ok(p1.includes(`self_repo: ${SELF_REPO}`));
  assert.ok(p1.includes('lang="ts"'));
  assert.ok(p1.includes(String(DEFAULT_MAX_STAGNANT_ATTEMPTS)));
  for (const ap of CF_AGENTS_ANTI_PATTERNS) {
    assert.ok(p1.includes(ap));
  }
});

test("optimizer dispatches write_file, run_build_and_test, fetch_open_issues, create_branch_commit_pr, and finish", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-parity-"));
  try {
    const tools = new CodingWorkspaceTools(dir);
    const agent = new CfAgentsCodeOptimizerAgent(tools);
    const report = await agent.run({
      taskId: "parity-dispatch",
      mode: "dogfood-self",
      targetSubtree: "src",
      issueFetcher: async () =>
        new Response(
          JSON.stringify([{ number: 99, title: "sample", state: "open", html_url: "https://example.com/99", labels: [] }]),
          { status: 200 },
        ),
      planner: () => ({
        calls: [
          { tool: "write_file", args: { path: "src/note.ts", content: "export const note = 1;\n" } },
          { tool: "run_build_and_test", args: { kind: "node:version" } },
          { tool: "fetch_open_issues", args: { repo: UPSTREAM_REPO, limit: 1 } },
          {
            tool: "create_branch_commit_pr",
            args: {
              targetRepo: SELF_REPO,
              branch: "feat/parity-check",
              commitMessage: "chore: test",
              title: "chore: test",
              body: "test",
              dryRun: true,
            },
          },
          { tool: "finish", args: { summary: "all tools wired", improved: true } },
        ],
      }),
    });
    assert.equal(report.finished, true);
    assert.equal(report.toolCallsExecuted, 5);
    assert.ok(report.history.every((h) => h.ok), JSON.stringify(report.history));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("repository contains zero stale fork or legacy LLM references", () => {
  const forbidden = new RegExp(
    [
      "tuannx/" + "agents",
      "muse" + "-ember",
      "META" + "_API_KEY",
      "api\\.meta" + "\\.ai",
      "meta-model" + "-api",
    ].join("|"),
    "i",
  );
  const skipDirs = new Set([".git", "node_modules", "dist"]);
  const walk = (cur: string): string[] => {
    const hits: string[] = [];
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (skipDirs.has(entry.name)) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) hits.push(...walk(full));
      else if (entry.isFile() && /\.(ts|js|json|yaml|yml|md|sh)$/.test(entry.name)) {
        const text = fs.readFileSync(full, "utf8");
        if (forbidden.test(text)) {
          hits.push(path.relative(process.cwd(), full));
        }
      }
    }
    return hits;
  };
  assert.deepEqual(walk(process.cwd()), []);
});
