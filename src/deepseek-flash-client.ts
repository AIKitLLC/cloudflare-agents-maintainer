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

import crypto from "node:crypto";

export const DEEPSEEK_PROVIDER_NAME = "deepseek";
export const DEEPSEEK_DEFAULT_BASE_URL = "https://api.deepseek.com/v1";
export const DEEPSEEK_DEFAULT_MODEL = "deepseek-flash";
export const DEEPSEEK_DEFAULT_MODEL_CHAIN = ["deepseek-flash"] as const;
export const DEEPSEEK_API_KEY_ENVS = ["DEEPSEEK_API_KEY"] as const;
export const DEEPSEEK_MODELS_ENV = "OSM_DEEPSEEK_MODELS";
export const DEEPSEEK_MAX_OUTPUT_TOKENS = 262_144;
export const DEFAULT_CACHE_ROUTING_KEY = "osm-cloudflare-agents";

export const OPENROUTER_DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
export const OPENROUTER_DEFAULT_MODEL = "openrouter/free";
export const GEMINI_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
export const GEMINI_DEFAULT_MODEL = "gemini-2.5-flash";

export interface LlmTokenUsage {
  promptTokens: number;
  completionTokens: number;
  promptCacheHitTokens: number;
  promptCacheMissTokens: number;
  promptCacheHitRatePct: number;
}

export interface LlmEndpointConfig {
  provider: "deepseek" | "openrouter" | "gemini";
  baseUrl: string;
  model: string;
  apiKey: string;
  keyEnvSource: string;
  maxOutputTokens: number;
  omitJsonObjectResponseFormat: boolean;
}

export interface DeepSeekFlashConfig {
  provider: string;
  baseUrl: string;
  defaultModel: string;
  modelChain: string[];
  apiKey: string | null;
  keyEnvSource: "DEEPSEEK_API_KEY" | null;
  maxOutputTokens: number;
  omitJsonObjectResponseFormat: true;
}

export interface DeepSeekFlashReadiness {
  provider: string;
  base_url: string;
  default_model: string;
  model_chain: string[];
  fallback_providers: string[];
  api_key_envs: string[];
  key_configured: boolean;
  key_env_source: "DEEPSEEK_API_KEY" | null;
  max_output_tokens: number;
  omit_json_object_response_format: true;
}

export interface DeepSeekCompletionRequest {
  system: string;
  user: string;
  maxTokens?: number;
  temperature?: number;
  cacheRoutingKey?: string;
}

export interface DeepSeekCompletionResponse {
  provider: string;
  model: string;
  text: string;
  status: number;
  attempts: number;
  usage: LlmTokenUsage | null;
}

export function parseLlmTokenUsage(raw: Record<string, unknown> | null | undefined): LlmTokenUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const usage = (raw.usage && typeof raw.usage === "object"
    ? (raw.usage as Record<string, unknown>)
    : null);
  const gemMeta = (raw.usageMetadata && typeof raw.usageMetadata === "object"
    ? (raw.usageMetadata as Record<string, unknown>)
    : null);

  let promptTokens = 0;
  let completionTokens = 0;
  let hitTokens = 0;
  let missTokens = 0;

  if (usage) {
    promptTokens = Number(usage.prompt_tokens ?? 0) || 0;
    completionTokens = Number(usage.completion_tokens ?? 0) || 0;
    const details =
      usage.prompt_tokens_details && typeof usage.prompt_tokens_details === "object"
        ? (usage.prompt_tokens_details as Record<string, unknown>)
        : null;
    if (typeof usage.prompt_cache_hit_tokens === "number") {
      hitTokens = Math.max(0, usage.prompt_cache_hit_tokens);
      missTokens =
        typeof usage.prompt_cache_miss_tokens === "number"
          ? Math.max(0, usage.prompt_cache_miss_tokens)
          : Math.max(0, promptTokens - hitTokens);
    } else if (details && typeof details.cached_tokens === "number") {
      hitTokens = Math.max(0, details.cached_tokens);
      missTokens = Math.max(0, promptTokens - hitTokens);
    } else {
      missTokens = promptTokens;
    }
  } else if (gemMeta) {
    promptTokens = Number(gemMeta.promptTokenCount ?? 0) || 0;
    completionTokens = Number(gemMeta.candidatesTokenCount ?? 0) || 0;
    hitTokens = Math.max(0, Number(gemMeta.cachedContentTokenCount ?? 0) || 0);
    missTokens = Math.max(0, promptTokens - hitTokens);
  } else {
    return null;
  }

  const total = hitTokens + missTokens;
  const rate = total > 0 ? Number(((hitTokens / total) * 100).toFixed(2)) : 0;
  return {
    promptTokens,
    completionTokens,
    promptCacheHitTokens: hitTokens,
    promptCacheMissTokens: missTokens,
    promptCacheHitRatePct: rate,
  };
}

/**
 * Immutable static prefix placed at the front of every turn so DeepSeek KV-cache
 * hits remain >= 95% across long multi-turn runs.
 */
export function buildImmutableSystemPrefix(repoSlug: string, staticInstructions: string): string {
  return [
    `# OSS Maintainer Agent — ${repoSlug}`,
    "You are an autonomous TypeScript maintainer operating inside a sandboxed fork worktree.",
    "Upstream is read-only. Never write secrets or break Agent hibernation/barrel invariants.",
    "",
    "## Static Output Contract (do not repeat in dynamic tail)",
    'Return strictly ONE raw JSON object: {"calls":[{"tool":"...","args":{}}],"finish":false,"summary":"..."}',
    "",
    "## Repository Instructions",
    staticInstructions.trim(),
  ].join("\n");
}

/**
 * Ultra-compact 1-line dynamic turn cursor kept in the uncached prompt tail.
 */
export function renderCompactTurnCursor(
  turn: number,
  maxTurns: number,
  editsApplied: number,
  maxFiles: number,
  flag?: string,
): string {
  const suffix = flag ? ` | ${flag}` : "";
  return `Turn ${turn}/${maxTurns} | edits=${editsApplied}/${maxFiles}${suffix}`;
}

/**
 * Tracks unchanged file-read observations per task so identical multi-KB reads
 * emitted in an earlier turn K collapse to a 1-line cache reference pointer.
 */
export class ReadObservationCache {
  private readonly seen = new Map<string, { digest: string; turn: number }>();

  record(filePath: string, content: string, turn: number): { text: string; deduplicated: boolean; savedBytes: number } {
    const digest = crypto.createHash("sha256").update(content).digest("hex").slice(0, 16);
    const prev = this.seen.get(filePath);
    if (prev && prev.digest === digest) {
      const ref = `[cache-ref: ${filePath} unchanged since Turn ${prev.turn}]`;
      const savedBytes = Math.max(0, Buffer.byteLength(content, "utf8") - Buffer.byteLength(ref, "utf8"));
      return { text: ref, deduplicated: true, savedBytes };
    }
    this.seen.set(filePath, { digest, turn });
    return { text: content, deduplicated: false, savedBytes: 0 };
  }

  invalidate(filePath: string): void {
    this.seen.delete(filePath);
  }
}

export class DeepSeekFlashError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeepSeekFlashError";
  }
}

function nonBlank(env: NodeJS.ProcessEnv, name: string): string | null {
  const val = env[name];
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isAllowedLlmBaseUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") {
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "[::1]" ||
      parsed.hostname === "::1"
    );
  }
  return false;
}

export function resolveDeepSeekFlashConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides?: { baseUrl?: string; modelChain?: string[]; apiKey?: string },
): DeepSeekFlashConfig {
  const rawBaseUrl = (
    overrides?.baseUrl ??
    nonBlank(env, "OSM_DEEPSEEK_BASE_URL") ??
    nonBlank(env, "DEEPSEEK_BASE_URL") ??
    DEEPSEEK_DEFAULT_BASE_URL
  ).replace(/\/+$/, "");

  if (!isAllowedLlmBaseUrl(rawBaseUrl)) {
    throw new DeepSeekFlashError(
      `Disallowed DeepSeek API base URL '${rawBaseUrl}': must use https:// or loopback http://`,
    );
  }

  let keyEnvSource: DeepSeekFlashConfig["keyEnvSource"] = null;
  let apiKey: string | null = null;
  if (overrides?.apiKey?.trim()) {
    apiKey = overrides.apiKey.trim();
    keyEnvSource = "DEEPSEEK_API_KEY";
  } else {
    const primary = nonBlank(env, "DEEPSEEK_API_KEY");
    if (primary) {
      apiKey = primary;
      keyEnvSource = "DEEPSEEK_API_KEY";
    }
  }

  const modelsRaw =
    nonBlank(env, DEEPSEEK_MODELS_ENV) ??
    nonBlank(env, "OSM_DEEPSEEK_MODEL") ??
    nonBlank(env, "DEEPSEEK_MODEL") ??
    "";
  const parsedChain = overrides?.modelChain
    ? overrides.modelChain.map((m) => m.trim()).filter(Boolean)
    : modelsRaw.length > 0
      ? modelsRaw.split(",").map((m) => m.trim()).filter(Boolean)
      : [...DEEPSEEK_DEFAULT_MODEL_CHAIN];
  const modelChain = parsedChain.length > 0 ? parsedChain : [DEEPSEEK_DEFAULT_MODEL];

  return {
    provider: DEEPSEEK_PROVIDER_NAME,
    baseUrl: rawBaseUrl,
    defaultModel: modelChain[0],
    modelChain,
    apiKey,
    keyEnvSource,
    maxOutputTokens: DEEPSEEK_MAX_OUTPUT_TOKENS,
    omitJsonObjectResponseFormat: true,
  };
}

/**
 * Resolves the prioritized LLM endpoint chain:
 * 1. DeepSeek Flash (`deepseek-flash` on `https://api.deepseek.com/v1`, `DEEPSEEK_API_KEY`)
 * 2. OpenRouter (`OPENROUTER_API_KEY`, optional `OSM_OPENROUTER_MODEL`)
 * 3. Gemini OpenAI-compat (`GEMINI_API_KEY`, optional `OSM_GEMINI_MODEL`)
 */
export function resolveLlmFallbackChain(
  env: NodeJS.ProcessEnv = process.env,
): LlmEndpointConfig[] {
  const endpoints: LlmEndpointConfig[] = [];
  const deepseek = resolveDeepSeekFlashConfig(env);
  if (deepseek.apiKey && deepseek.keyEnvSource) {
    for (const model of deepseek.modelChain) {
      endpoints.push({
        provider: "deepseek",
        baseUrl: deepseek.baseUrl,
        model,
        apiKey: deepseek.apiKey,
        keyEnvSource: deepseek.keyEnvSource,
        maxOutputTokens: DEEPSEEK_MAX_OUTPUT_TOKENS,
        omitJsonObjectResponseFormat: true,
      });
    }
  }

  const orKey = nonBlank(env, "OPENROUTER_API_KEY");
  if (orKey) {
    const orBase = (nonBlank(env, "OSM_OPENROUTER_BASE_URL") ?? OPENROUTER_DEFAULT_BASE_URL).replace(/\/+$/, "");
    if (!isAllowedLlmBaseUrl(orBase)) {
      throw new DeepSeekFlashError(`Disallowed OpenRouter base URL '${orBase}'`);
    }
    endpoints.push({
      provider: "openrouter",
      baseUrl: orBase,
      model: nonBlank(env, "OSM_OPENROUTER_MODEL") ?? OPENROUTER_DEFAULT_MODEL,
      apiKey: orKey,
      keyEnvSource: "OPENROUTER_API_KEY",
      maxOutputTokens: 16_384,
      omitJsonObjectResponseFormat: false,
    });
  }

  const gemKey = nonBlank(env, "GEMINI_API_KEY");
  if (gemKey) {
    const gemBase = (nonBlank(env, "OSM_GEMINI_BASE_URL") ?? GEMINI_DEFAULT_BASE_URL).replace(/\/+$/, "");
    if (!isAllowedLlmBaseUrl(gemBase)) {
      throw new DeepSeekFlashError(`Disallowed Gemini base URL '${gemBase}'`);
    }
    endpoints.push({
      provider: "gemini",
      baseUrl: gemBase,
      model: nonBlank(env, "OSM_GEMINI_MODEL") ?? GEMINI_DEFAULT_MODEL,
      apiKey: gemKey,
      keyEnvSource: "GEMINI_API_KEY",
      maxOutputTokens: 16_384,
      omitJsonObjectResponseFormat: false,
    });
  }

  return endpoints;
}

export function summarizeDeepSeekFlashReadiness(
  env: NodeJS.ProcessEnv = process.env,
): DeepSeekFlashReadiness {
  const cfg = resolveDeepSeekFlashConfig(env);
  const fallbacks: string[] = [];
  if (nonBlank(env, "OPENROUTER_API_KEY")) fallbacks.push("openrouter");
  if (nonBlank(env, "GEMINI_API_KEY")) fallbacks.push("gemini");
  return {
    provider: cfg.provider,
    base_url: cfg.baseUrl,
    default_model: cfg.defaultModel,
    model_chain: [...cfg.modelChain],
    fallback_providers: fallbacks,
    api_key_envs: [...DEEPSEEK_API_KEY_ENVS],
    key_configured: cfg.apiKey !== null,
    key_env_source: cfg.keyEnvSource,
    max_output_tokens: cfg.maxOutputTokens,
    omit_json_object_response_format: true,
  };
}

/**
 * Unified OpenAI-compatible client prioritizing DeepSeek Flash (`deepseek-flash`,
 * `https://api.deepseek.com/v1`, `max_tokens: 262144`, strictly omitting `response_format`),
 * falling back to OpenRouter & Gemini.
 */
export class DeepSeekFlashClient {
  private readonly endpoints: LlmEndpointConfig[];
  private readonly timeoutMs: number;

  constructor(endpoints: LlmEndpointConfig[], options?: { timeoutMs?: number }) {
    this.endpoints = endpoints;
    this.timeoutMs = Math.max(500, options?.timeoutMs ?? 60_000);
  }

  static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
    overrides?: { baseUrl?: string; modelChain?: string[]; apiKey?: string },
    options?: { timeoutMs?: number },
  ): DeepSeekFlashClient {
    if (overrides) {
      const ds = resolveDeepSeekFlashConfig(env, overrides);
      const eps: LlmEndpointConfig[] = ds.apiKey && ds.keyEnvSource
        ? ds.modelChain.map((model) => ({
            provider: "deepseek",
            baseUrl: ds.baseUrl,
            model,
            apiKey: ds.apiKey!,
            keyEnvSource: ds.keyEnvSource!,
            maxOutputTokens: DEEPSEEK_MAX_OUTPUT_TOKENS,
            omitJsonObjectResponseFormat: true,
          }))
        : [];
      return new DeepSeekFlashClient(eps, options);
    }
    return new DeepSeekFlashClient(resolveLlmFallbackChain(env), options);
  }

  getEndpoints(): LlmEndpointConfig[] {
    return this.endpoints.map((ep) => ({ ...ep, apiKey: "[REDACTED]" }));
  }

  async complete(req: DeepSeekCompletionRequest): Promise<DeepSeekCompletionResponse> {
    if (this.endpoints.length === 0) {
      throw new DeepSeekFlashError(
        "No LLM provider configured (set DEEPSEEK_API_KEY, OPENROUTER_API_KEY, or GEMINI_API_KEY)",
      );
    }
    const errors: string[] = [];
    let attempts = 0;

    for (const ep of this.endpoints) {
      attempts += 1;
      const body: Record<string, unknown> = {
        model: ep.model,
        messages: [
          { role: "system", content: req.system },
          { role: "user", content: req.user },
        ],
        max_tokens: req.maxTokens ?? ep.maxOutputTokens,
      };
      if (typeof req.temperature === "number") {
        body.temperature = req.temperature;
      }
      if (ep.provider === "deepseek") {
        body.user_id = req.cacheRoutingKey ?? DEFAULT_CACHE_ROUTING_KEY;
      }
      // Strictly omit `response_format` on DeepSeek Flash to avoid U+0020 space-replacement.

      try {
        const res = await fetch(`${ep.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${ep.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) {
          errors.push(`${ep.provider}/${ep.model}: HTTP ${res.status}`);
          continue;
        }
        const json = (await res.json()) as Record<string, unknown> & {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const content = json.choices?.[0]?.message?.content;
        if (typeof content !== "string") {
          errors.push(`${ep.provider}/${ep.model}: empty message content`);
          continue;
        }
        return {
          provider: ep.provider,
          model: ep.model,
          text: content,
          status: res.status,
          attempts,
          usage: parseLlmTokenUsage(json),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${ep.provider}/${ep.model}: ${msg.slice(0, 120)}`);
      }
    }

    throw new DeepSeekFlashError(`All LLM providers failed: ${errors.join("; ")}`);
  }
}
