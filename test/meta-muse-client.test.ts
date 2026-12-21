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
import http from "node:http";
import { test } from "node:test";
import {
  META_DEFAULT_BASE_URL,
  META_DEFAULT_MODEL,
  META_MAX_OUTPUT_TOKENS,
  MetaMuseClient,
  resolveLlmFallbackChain,
  resolveMetaMuseConfig,
  summarizeMetaMuseReadiness,
} from "../src/meta-muse-client.ts";

test("resolveMetaMuseConfig defaults to muse-ember-1.1 on api.meta.ai and honors MODEL_API_KEY alias", () => {
  const aliasVal = ["meta", "alias", "unit"].join("-");
  const cfg = resolveMetaMuseConfig({ MODEL_API_KEY: aliasVal });
  assert.equal(cfg.provider, "meta-model-api");
  assert.equal(cfg.baseUrl, META_DEFAULT_BASE_URL);
  assert.equal(cfg.defaultModel, META_DEFAULT_MODEL);
  assert.deepEqual(cfg.modelChain, ["muse-ember-1.1", "muse-ember-1.0"]);
  assert.equal(cfg.keyEnvSource, "MODEL_API_KEY");
  assert.equal(cfg.maxOutputTokens, META_MAX_OUTPUT_TOKENS);
  assert.equal(cfg.omitJsonObjectResponseFormat, true);

  const summary = summarizeMetaMuseReadiness({ MODEL_API_KEY: aliasVal });
  assert.equal(summary.key_configured, true);
  assert.equal(JSON.stringify(summary).includes(aliasVal), false);
});

test("resolveLlmFallbackChain orders Meta Muse ahead of OpenRouter and Gemini", () => {
  const chain = resolveLlmFallbackChain({
    META_API_KEY: ["meta", "key", "demo"].join("-"),
    OPENROUTER_API_KEY: ["or", "key", "demo"].join("-"),
    GEMINI_API_KEY: ["gem", "key", "demo"].join("-"),
  });
  assert.equal(chain[0].provider, "meta-model-api");
  assert.equal(chain[0].model, "muse-ember-1.1");
  assert.equal(chain[1].provider, "meta-model-api");
  assert.equal(chain[1].model, "muse-ember-1.0");
  assert.equal(chain[2].provider, "openrouter");
  assert.equal(chain[3].provider, "gemini");
});

test("MetaMuseClient sends max_tokens 262144, omits response_format, and falls back across Meta and OpenRouter", async () => {
  const received: Array<{ path: string; auth: string; body: Record<string, unknown> }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      received.push({
        path: String(req.url ?? ""),
        auth: String(req.headers.authorization ?? ""),
        body,
      });
      if (String(body.model).startsWith("muse-ember-")) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unavailable" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "{\"ok\":true}" } }] }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const metaVal = ["meta", "unit", "placeholder"].join("-");
    const orVal = ["or", "unit", "placeholder"].join("-");
    const base = `http://127.0.0.1:${addr.port}/v1`;
    const client = MetaMuseClient.fromEnv({
      META_API_KEY: metaVal,
      OSM_META_BASE_URL: base,
      OSM_META_MODELS: "muse-ember-1.1,muse-ember-1.0",
      OPENROUTER_API_KEY: orVal,
      OSM_OPENROUTER_BASE_URL: base,
    });
    const out = await client.complete({ system: "sys", user: "usr" });
    assert.equal(out.provider, "openrouter");
    assert.equal(out.attempts, 3);
    assert.equal(out.text, "{\"ok\":true}");
    assert.equal(received[0].auth, `Bearer ${metaVal}`);
    assert.equal(received[0].body.max_tokens, 262_144);
    assert.equal("response_format" in received[0].body, false);
    assert.equal(received[1].body.model, "muse-ember-1.0");
    assert.equal("response_format" in received[1].body, false);
    assert.equal(received[2].auth, `Bearer ${orVal}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
