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
  DEEPSEEK_DEFAULT_BASE_URL,
  DEEPSEEK_DEFAULT_MODEL,
  DEEPSEEK_MAX_OUTPUT_TOKENS,
  DEFAULT_CACHE_ROUTING_KEY,
  DeepSeekFlashClient,
  ReadObservationCache,
  parseLlmTokenUsage,
  resolveDeepSeekFlashConfig,
  resolveLlmFallbackChain,
  summarizeDeepSeekFlashReadiness,
} from "../src/deepseek-flash-client.ts";

test("resolveDeepSeekFlashConfig defaults to deepseek-flash on api.deepseek.com/v1 and honors overrides", () => {
  const keyVal = ["ds", "unit", "val"].join("-");
  const cfg = resolveDeepSeekFlashConfig({
    DEEPSEEK_API_KEY: keyVal,
    DEEPSEEK_MODEL: "deepseek-flash",
  });
  assert.equal(cfg.provider, "deepseek");
  assert.equal(cfg.baseUrl, DEEPSEEK_DEFAULT_BASE_URL);
  assert.equal(cfg.defaultModel, DEEPSEEK_DEFAULT_MODEL);
  assert.deepEqual(cfg.modelChain, ["deepseek-flash"]);
  assert.equal(cfg.keyEnvSource, "DEEPSEEK_API_KEY");
  assert.equal(cfg.maxOutputTokens, DEEPSEEK_MAX_OUTPUT_TOKENS);
  assert.equal(cfg.omitJsonObjectResponseFormat, true);

  const summary = summarizeDeepSeekFlashReadiness({ DEEPSEEK_API_KEY: keyVal });
  assert.equal(summary.key_configured, true);
  assert.equal(JSON.stringify(summary).includes(keyVal), false);
});

test("resolveLlmFallbackChain orders DeepSeek Flash ahead of OpenRouter and Gemini", () => {
  const chain = resolveLlmFallbackChain({
    DEEPSEEK_API_KEY: ["ds", "key", "demo"].join("-"),
    OPENROUTER_API_KEY: ["or", "key", "demo"].join("-"),
    GEMINI_API_KEY: ["gem", "key", "demo"].join("-"),
  });
  assert.equal(chain[0].provider, "deepseek");
  assert.equal(chain[0].model, "deepseek-flash");
  assert.equal(chain[1].provider, "openrouter");
  assert.equal(chain[2].provider, "gemini");
});

test("parseLlmTokenUsage parses DeepSeek native, OpenAI cached_tokens, and Gemini usageMetadata", () => {
  const ds = parseLlmTokenUsage({
    usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_cache_hit_tokens: 960, prompt_cache_miss_tokens: 40 },
  });
  assert.equal(ds?.promptCacheHitRatePct, 96);

  const oai = parseLlmTokenUsage({
    usage: { prompt_tokens: 200, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 190 } },
  });
  assert.equal(oai?.promptCacheHitRatePct, 95);

  const gem = parseLlmTokenUsage({
    usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 30, cachedContentTokenCount: 480 },
  });
  assert.equal(gem?.promptCacheHitRatePct, 96);
});

test("ReadObservationCache collapses unchanged reads to [cache-ref] and invalidates on edit", () => {
  const cache = new ReadObservationCache();
  const body = "export const state = 1;\n".repeat(20);
  const first = cache.record("src/a.ts", body, 1);
  assert.equal(first.deduplicated, false);
  const second = cache.record("src/a.ts", body, 2);
  assert.equal(second.deduplicated, true);
  assert.equal(second.text, "[cache-ref: src/a.ts unchanged since Turn 1]");
  assert.ok(second.savedBytes > 0);
  cache.invalidate("src/a.ts");
  const third = cache.record("src/a.ts", body, 3);
  assert.equal(third.deduplicated, false);
});

test("DeepSeekFlashClient sends user_id routing key, max_tokens 262144, omits response_format, and falls back to OpenRouter", async () => {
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
      if (String(body.model).startsWith("deepseek-")) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unavailable" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "{\"ok\":true}" } }],
          usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 96 } },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const dsVal = ["ds", "unit", "placeholder"].join("-");
    const orVal = ["or", "unit", "placeholder"].join("-");
    const base = `http://127.0.0.1:${addr.port}/v1`;
    const client = DeepSeekFlashClient.fromEnv({
      DEEPSEEK_API_KEY: dsVal,
      DEEPSEEK_BASE_URL: base,
      OSM_DEEPSEEK_MODELS: "deepseek-flash",
      OPENROUTER_API_KEY: orVal,
      OSM_OPENROUTER_BASE_URL: base,
    });
    const out = await client.complete({ system: "sys", user: "usr" });
    assert.equal(out.provider, "openrouter");
    assert.equal(out.attempts, 2);
    assert.equal(out.text, "{\"ok\":true}");
    assert.equal(out.usage?.promptCacheHitRatePct, 96);
    assert.equal(received[0].auth, `Bearer ${dsVal}`);
    assert.equal(received[0].body.model, "deepseek-flash");
    assert.equal(received[0].body.user_id, DEFAULT_CACHE_ROUTING_KEY);
    assert.equal(received[0].body.max_tokens, 262_144);
    assert.equal("response_format" in received[0].body, false);
    assert.equal(received[1].auth, `Bearer ${orVal}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
