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
import { EXPOSED_TOOLS, OsmMcpServer } from "../src/osm-mcp-server.ts";

test("OsmMcpServer exposes exactly the 6 canonical osm.* tools over JSON-RPC 2.0", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-mcp-"));
  try {
    fs.writeFileSync(
      path.join(dir, "lessons.json"),
      JSON.stringify({
        schema_version: "1.0",
        lessons: [
          { lesson_id: "LESSON-1", problem_id: "PROB-ALL-EMPTY-STREAM", gate_id: "GATE-CUSTOM-CF-EMPTY-STREAM-RECOVERY" },
        ],
      }),
    );

    const server = new OsmMcpServer(dir);
    const init = JSON.parse(
      (await server.handleMessage(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
      ))!,
    ) as { result: { protocolVersion: string; serverInfo: { name: string } } };
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.equal(init.result.serverInfo.name, "oss-maintainer-mcp");

    const list = JSON.parse(
      (await server.handleMessage(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })))!,
    ) as { result: { tools: Array<{ name: string }> } };
    assert.deepEqual(
      list.result.tools.map((t) => t.name),
      [...EXPOSED_TOOLS],
    );

    const pairs = JSON.parse(
      (await server.handleMessage(
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "osm.list_pairs", arguments: {} } }),
      ))!,
    ) as { result: { structuredContent: { pairs: Array<{ id: string; upstream_automation: boolean }> } } };
    assert.equal(pairs.result.structuredContent.pairs[0].id, "cloudflare-agents");
    assert.equal(pairs.result.structuredContent.pairs[0].upstream_automation, false);

    const lessons = JSON.parse(
      (await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "osm.query_lessons", arguments: { problem_id: "PROB-ALL-EMPTY-STREAM" } },
        }),
      ))!,
    ) as { result: { structuredContent: { count: number } } };
    assert.equal(lessons.result.structuredContent.count, 1);

    const unknown = JSON.parse(
      (await server.handleMessage(
        JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "osm.nonexistent" } }),
      ))!,
    ) as { error: { code: number } };
    assert.equal(unknown.error.code, -32602);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
