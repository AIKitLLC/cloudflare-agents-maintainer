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
  EmbeddedCfChatAgent,
  McpClientManagerRouter,
  checkBarrelCycleZeroGate,
  checkEmptyStreamRecoveryGate,
  checkHibernationSymmetryGate,
  findEagerConstructorMessageReads,
  runCfAgentsSelfCheck,
} from "../src/cf-agents-maintainer.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("EmbeddedCfChatAgent enforces wake-before-read and preserves sibling budget fields across hibernate/restore", () => {
  const agent = new EmbeddedCfChatAgent({ timestamp: "2026-12-20T01:00:00.000Z" });
  assert.throws(() => agent.getMessages(), /onStart/);
  assert.equal(agent.getConstructorTouchedMessages(), false);

  agent.onStart();
  agent.appendMessage("user", "hello cloudflare agent");
  agent.recordUsage(0.05, 0.01, "proc-1");
  const snap = agent.hibernate();

  const woken = new EmbeddedCfChatAgent();
  woken.onStart(snap);
  assert.deepEqual(woken.getBudget(), agent.getBudget());
  assert.equal(woken.getMessages().length, 1);
});

test("McpClientManagerRouter routes tool calls to registered MCP servers", async () => {
  const router = new McpClientManagerRouter();
  router.register("rul-codegraph", async (tool, args) => ({ tool, args, ok: true }));
  assert.deepEqual(router.listServers(), ["rul-codegraph"]);
  const out = (await router.call("rul-codegraph", "graph_lookup", { name: "Agent" })) as { ok: boolean };
  assert.equal(out.ok, true);
  await assert.rejects(() => router.call("missing", "ping"), /not registered/);
});

test("findEagerConstructorMessageReads catches Agent reads and ignores SessionLink LHS writes", () => {
  const bad = "export class LeakyAgent extends Agent { constructor() { super(); console.log(this.messages.length); } }";
  const good = "export class CleanAgent extends Agent { constructor() { super(); this.ready = false; } }";
  const sessionLinkWrite = "class SessionLink { messages: unknown[]; constructor(w: { state: { messages: unknown[] } }) { this.messages = [...w.state.messages]; } }";
  assert.equal(findEagerConstructorMessageReads(bad).length, 1);
  assert.equal(findEagerConstructorMessageReads(good).length, 0);
  assert.equal(findEagerConstructorMessageReads(sessionLinkWrite).length, 0);
});

test("Custom CF gates pass on healthy inputs and catch regressions", () => {
  assert.equal(checkEmptyStreamRecoveryGate().passed, true);

  const dir = makeTempDir("cf-gates-");
  try {
    fs.writeFileSync(path.join(dir, "bad.ts"), "export class BadAgent extends Agent { constructor() { super(); this.cached = this.messages; } }\n");
    assert.equal(checkHibernationSymmetryGate(dir).passed, false);

    fs.writeFileSync(path.join(dir, "index.ts"), "export { a } from './a.ts';\n");
    fs.writeFileSync(path.join(dir, "a.ts"), "import { nonexistent } from './index.ts';\nexport const a = nonexistent;\n");
    assert.equal(checkBarrelCycleZeroGate(dir).passed, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runCfAgentsSelfCheck passes end-to-end with DeepSeek Flash readiness and schema-valid receipt", async () => {
  const dir = makeTempDir("cf-selfcheck-");
  const receiptPath = path.join(dir, "codegraph-receipt.json");
  try {
    const report = await runCfAgentsSelfCheck({ mode: "selfcheck", receiptOut: receiptPath });
    assert.equal(report.passed, true, JSON.stringify(report.gates, null, 2));
    assert.equal(report.llmProvider.provider, "deepseek");
    assert.equal(report.llmProvider.default_model, "deepseek-flash");
    assert.equal(report.llmProvider.base_url, "https://api.deepseek.com/v1");
    assert.equal(report.llmProvider.max_output_tokens, 262_144);
    assert.equal(report.llmProvider.omit_json_object_response_format, true);
    if (report.receipt) {
      assert.equal(fs.existsSync(receiptPath), true);
      const parsed = JSON.parse(fs.readFileSync(receiptPath, "utf8")) as Record<string, unknown>;
      assert.equal(parsed.schema_version, "1.0");
      assert.equal(parsed.language, "typescript");
      assert.equal(parsed.passed, true);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
