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

export const META_PROVIDER_NAME = "meta-model-api";
export const META_DEFAULT_BASE_URL = "https://api.meta.ai/v1";
export const META_DEFAULT_MODEL = "muse-ember-1.1";
export const META_DEFAULT_MODEL_CHAIN = ["muse-ember-1.1", "muse-ember-1.0"] as const;
export const META_API_KEY_ENVS = ["META_API_KEY", "MODEL_API_KEY"] as const;
export const META_MODELS_ENV = "OSM_META_MODELS";
export const META_MAX_OUTPUT_TOKENS = 262_144;

export const OPENROUTER_DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
export const OPENROUTER_DEFAULT_MODEL = "openrouter/free";
export const GEMINI_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
export const GEMINI_DEFAULT_MODEL = "gemini-2.5-flash";

export interface LlmEndpointConfig {
  provider: "meta-model-api" | "openrouter" | "gemini";
  baseUrl: string;
  model: string;
  apiKey: string;
  keyEnvSource: string;
  maxOutputTokens: number;
  omitJsonObjectResponseFormat: boolean;
}

export interface MetaMuseConfig {
  provider: string;
  baseUrl: string;
  defaultModel: string;
  modelChain: string[];
  apiKey: string | null;
  keyEnvSource: "META_API_KEY" | "MODEL_API_KEY" | null;
  maxOutputTokens: number;
  omitJsonObjectResponseFormat: true;
}

export interface MetaMuseReadiness {
  provider: string;
  base_url: string;
  default_model: string;
  model_chain: string[];
  fallback_providers: string[];
  api_key_envs: string[];
  key_configured: boolean;
  key_env_source: "META_API_KEY" | "MODEL_API_KEY" | null;
  max_output_tokens: number;
  omit_json_object_response_format: true;
}

export interface MetaCompletionRequest {
  system: string;
  user: string;
  maxTokens?: number;
  temperature?: number;
}

export interface MetaCompletionResponse {
  provider: string;
  model: string;
  text: string;
  status: number;
  attempts: number;
}

export class MetaMuseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MetaMuseError";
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

export const isAllowedMetaBaseUrl = isAllowedLlmBaseUrl;

export function resolveMetaMuseConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides?: { baseUrl?: string; modelChain?: string[]; apiKey?: string },
): MetaMuseConfig {
  const rawBaseUrl = (
    overrides?.baseUrl ??
    nonBlank(env, "OSM_META_BASE_URL") ??
    META_DEFAULT_BASE_URL
  ).replace(/\/+$/, "");

  if (!isAllowedLlmBaseUrl(rawBaseUrl)) {
    throw new MetaMuseError(
      `Disallowed Meta Model API base URL '${rawBaseUrl}': must use https:// or loopback http://`,
    );
  }

  let keyEnvSource: MetaMuseConfig["keyEnvSource"] = null;
  let apiKey: string | null = null;
  if (overrides?.apiKey?.trim()) {
    apiKey = overrides.apiKey.trim();
    keyEnvSource = "META_API_KEY";
  } else {
    const primary = nonBlank(env, "META_API_KEY");
    const alias = nonBlank(env, "MODEL_API_KEY");
    if (primary) {
      apiKey = primary;
      keyEnvSource = "META_API_KEY";
    } else if (alias) {
      apiKey = alias;
      keyEnvSource = "MODEL_API_KEY";
    }
  }

  const modelsRaw = nonBlank(env, META_MODELS_ENV) ?? nonBlank(env, "OSM_META_MODEL") ?? "";
  const parsedChain = overrides?.modelChain
    ? overrides.modelChain.map((m) => m.trim()).filter(Boolean)
    : modelsRaw.length > 0
      ? modelsRaw.split(",").map((m) => m.trim()).filter(Boolean)
      : [...META_DEFAULT_MODEL_CHAIN];
  const modelChain = parsedChain.length > 0 ? parsedChain : [META_DEFAULT_MODEL];

  return {
    provider: META_PROVIDER_NAME,
    baseUrl: rawBaseUrl,
    defaultModel: modelChain[0],
    modelChain,
    apiKey,
    keyEnvSource,
    maxOutputTokens: META_MAX_OUTPUT_TOKENS,
    omitJsonObjectResponseFormat: true,
  };
}

/**
 * Resolves the prioritized LLM endpoint chain:
 * 1. Meta Model API (`muse-ember-1.1` -> `muse-ember-1.0`, `META_API_KEY` | `MODEL_API_KEY`)
 * 2. OpenRouter (`OPENROUTER_API_KEY`, optional `OSM_OPENROUTER_MODEL`)
 * 3. Gemini OpenAI-compat (`GEMINI_API_KEY`, optional `OSM_GEMINI_MODEL`)
 */
export function resolveLlmFallbackChain(
  env: NodeJS.ProcessEnv = process.env,
): LlmEndpointConfig[] {
  const endpoints: LlmEndpointConfig[] = [];
  const meta = resolveMetaMuseConfig(env);
  if (meta.apiKey && meta.keyEnvSource) {
    for (const model of meta.modelChain) {
      endpoints.push({
        provider: "meta-model-api",
        baseUrl: meta.baseUrl,
        model,
        apiKey: meta.apiKey,
        keyEnvSource: meta.keyEnvSource,
        maxOutputTokens: META_MAX_OUTPUT_TOKENS,
        omitJsonObjectResponseFormat: true,
      });
    }
  }

  const orKey = nonBlank(env, "OPENROUTER_API_KEY");
  if (orKey) {
    const orBase = (nonBlank(env, "OSM_OPENROUTER_BASE_URL") ?? OPENROUTER_DEFAULT_BASE_URL).replace(/\/+$/, "");
    if (!isAllowedLlmBaseUrl(orBase)) {
      throw new MetaMuseError(`Disallowed OpenRouter base URL '${orBase}'`);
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
      throw new MetaMuseError(`Disallowed Gemini base URL '${gemBase}'`);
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

export function summarizeMetaMuseReadiness(
  env: NodeJS.ProcessEnv = process.env,
): MetaMuseReadiness {
  const cfg = resolveMetaMuseConfig(env);
  const fallbacks: string[] = [];
  if (nonBlank(env, "OPENROUTER_API_KEY")) fallbacks.push("openrouter");
  if (nonBlank(env, "GEMINI_API_KEY")) fallbacks.push("gemini");
  return {
    provider: cfg.provider,
    base_url: cfg.baseUrl,
    default_model: cfg.defaultModel,
    model_chain: [...cfg.modelChain],
    fallback_providers: fallbacks,
    api_key_envs: [...META_API_KEY_ENVS],
    key_configured: cfg.apiKey !== null,
    key_env_source: cfg.keyEnvSource,
    max_output_tokens: cfg.maxOutputTokens,
    omit_json_object_response_format: true,
  };
}

/**
 * Unified OpenAI-compatible client prioritizing Meta Model API (`muse-ember-1.1` -> `1.0`,
 * `max_tokens: 262144`, strictly omitting `response_format`), falling back to OpenRouter & Gemini.
 */
export class MetaMuseClient {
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
  ): MetaMuseClient {
    if (overrides) {
      const meta = resolveMetaMuseConfig(env, overrides);
      const eps: LlmEndpointConfig[] = meta.apiKey && meta.keyEnvSource
        ? meta.modelChain.map((model) => ({
            provider: "meta-model-api",
            baseUrl: meta.baseUrl,
            model,
            apiKey: meta.apiKey!,
            keyEnvSource: meta.keyEnvSource!,
            maxOutputTokens: META_MAX_OUTPUT_TOKENS,
            omitJsonObjectResponseFormat: true,
          }))
        : [];
      return new MetaMuseClient(eps, options);
    }
    return new MetaMuseClient(resolveLlmFallbackChain(env), options);
  }

  getEndpoints(): LlmEndpointConfig[] {
    return this.endpoints.map((ep) => ({ ...ep, apiKey: "[REDACTED]" }));
  }

  async complete(req: MetaCompletionRequest): Promise<MetaCompletionResponse> {
    if (this.endpoints.length === 0) {
      throw new MetaMuseError(
        "No LLM provider configured (set META_API_KEY, MODEL_API_KEY, OPENROUTER_API_KEY, or GEMINI_API_KEY)",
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
      // Strictly omit `response_format` on Meta Model API (unsupported json_object).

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
        const json = (await res.json()) as {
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
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${ep.provider}/${ep.model}: ${msg.slice(0, 120)}`);
      }
    }

    throw new MetaMuseError(`All LLM providers failed: ${errors.join("; ")}`);
  }
}
