/**
 * Catalog discovery for OpenAI-compatible endpoints.
 *
 * Gateways expose different metadata: plain `/v1/models` lists ids and
 * sometimes limits, LiteLLM's `/model/info` carries per-model limits and
 * prices, and Gemini-style `/v1beta/models` carries token limits. The helpers
 * here normalize those shapes into chat model specs and stay conservative for
 * anything they cannot prove (text-only, no reasoning, zero cost).
 */
import type { RefreshModelsContext } from "@earendil-works/pi-ai";

import type { ChatModelSpec } from "./spec.ts";

export const DISCOVERY_DEFAULTS = {
  contextWindow: 128_000,
  maxTokens: 16_384,
} as const;

export interface DiscoveredModel {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  vision?: boolean;
  reasoning?: boolean;
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

/** The API key to send during discovery: stored credential first, then the env var. */
export function credentialKey(
  credential: RefreshModelsContext["credential"],
  envVariable?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (credential) {
    if (credential.type === "api_key") {
      const key = credential.key?.trim();
      if (key) return key;
    } else {
      const token = credential.access?.trim();
      if (token) return token;
    }
  }
  if (!envVariable) return undefined;
  const value = env[envVariable]?.trim();
  return value || undefined;
}

function positive(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function nonNegative(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function perMillion(perToken: unknown): number | undefined {
  const value = nonNegative(perToken);
  return value === undefined ? undefined : value * 1_000_000;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Parse an OpenAI-style `{ data: [{ id, ... }] }` model list. */
export function parseOpenAIModelList(payload: unknown): DiscoveredModel[] {
  const data = asRecord(payload)?.data;
  if (!Array.isArray(data)) return [];
  const models: DiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const entry of data) {
    const raw = asRecord(entry);
    if (!raw) continue;
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const metadata = asRecord(raw.metadata);
    const architecture = asRecord(raw.architecture);
    const modalities = Array.isArray(architecture?.input_modalities)
      ? architecture.input_modalities
      : Array.isArray(raw.input_modalities)
        ? raw.input_modalities
        : undefined;
    const supported = Array.isArray(raw.supported_parameters) ? raw.supported_parameters : undefined;
    const contextWindow =
      positive(raw.context_length) ??
      positive(raw.context_window) ??
      positive(raw.max_input_tokens) ??
      positive(raw.max_context_length) ??
      positive(metadata?.context_limit);
    const maxTokens =
      positive(raw.max_output_tokens) ??
      positive(raw.max_completion_tokens) ??
      positive(raw.max_tokens) ??
      positive(metadata?.output_budget);
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : undefined;
    const pricing = asRecord(raw.pricing_usd_per_million);
    const cost =
      pricing !== undefined
        ? {
            input: nonNegative(pricing.prompt) ?? 0,
            output: nonNegative(pricing.completion) ?? 0,
            cacheRead: nonNegative(pricing.cached_prompt) ?? 0,
            cacheWrite: nonNegative(pricing.cache_write) ?? 0,
          }
        : undefined;
    models.push({
      id,
      ...(name ? { name } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxTokens ? { maxTokens } : {}),
      ...(modalities ? { vision: modalities.includes("image") } : raw.vision === true ? { vision: true } : {}),
      ...(raw.supports_reasoning === true || raw.reasoning === true || supported?.includes("reasoning")
        ? { reasoning: true }
        : {}),
      ...(cost ? { cost } : {}),
    });
  }
  return models;
}

/** Parse LiteLLM's `GET /model/info` response into model metadata. */
export function parseLiteLlmModelInfo(payload: unknown): DiscoveredModel[] {
  const data = asRecord(payload)?.data;
  if (!Array.isArray(data)) return [];
  const models: DiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const entry of data) {
    const raw = asRecord(entry);
    if (!raw) continue;
    const id =
      (typeof raw.model_name === "string" && raw.model_name.trim()) ||
      (typeof raw.model_id === "string" && raw.model_id.trim()) ||
      (typeof raw.id === "string" && raw.id.trim()) ||
      "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const info = asRecord(raw.model_info) ?? {};
    const params = asRecord(raw.litellm_params) ?? {};
    const contextWindow =
      positive(info.max_input_tokens) ??
      positive(info.max_tokens) ??
      positive(info.context_window);
    const maxTokens =
      positive(info.max_output_tokens) ??
      positive(info.max_completion_tokens) ??
      positive(info.output_tokens);
    const cost =
      info.input_cost_per_token !== undefined || info.output_cost_per_token !== undefined
        ? {
            input: perMillion(info.input_cost_per_token) ?? 0,
            output: perMillion(info.output_cost_per_token) ?? 0,
            cacheRead: perMillion(info.cache_read_input_token_cost) ?? 0,
            cacheWrite: perMillion(info.cache_creation_input_token_cost) ?? 0,
          }
        : undefined;
    const upstream = typeof params.model === "string" ? params.model.trim() : "";
    models.push({
      id,
      ...(upstream ? { name: upstream } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxTokens ? { maxTokens } : {}),
      ...(info.supports_vision === true ? { vision: true } : {}),
      ...(info.supports_reasoning === true ? { reasoning: true } : {}),
      ...(cost ? { cost } : {}),
    });
  }
  return models;
}

/** Parse a Gemini-style `{ models: [{ name, inputTokenLimit, outputTokenLimit }] }` list. */
export function parseGeminiModelList(payload: unknown): DiscoveredModel[] {
  const models = asRecord(payload)?.models;
  if (!Array.isArray(models)) return [];
  const result: DiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const entry of models) {
    const raw = asRecord(entry);
    if (!raw) continue;
    const rawName = typeof raw.name === "string" ? raw.name.trim() : "";
    const id = rawName.replace(/^models\//, "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const methods = Array.isArray(raw.supportedGenerationMethods)
      ? raw.supportedGenerationMethods
      : undefined;
    if (methods && !methods.includes("generateContent")) continue;
    const contextWindow = positive(raw.inputTokenLimit);
    const maxTokens = positive(raw.outputTokenLimit);
    const displayName =
      typeof raw.displayName === "string" && raw.displayName.trim() ? raw.displayName.trim() : undefined;
    result.push({
      id,
      ...(displayName ? { name: displayName } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxTokens ? { maxTokens } : {}),
    });
  }
  return result;
}

/** Turn discovered metadata into conservative chat model specs. */
export function toChatModelSpecs(models: readonly DiscoveredModel[]): ChatModelSpec[] {
  return models.map((model) => ({
    type: "chat" as const,
    id: model.id,
    name: model.name ?? model.id,
    reasoning: model.reasoning === true,
    input: model.vision ? (["text", "image"] as const) : (["text"] as const),
    cost: model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: model.contextWindow ?? DISCOVERY_DEFAULTS.contextWindow,
    maxTokens: Math.min(
      model.maxTokens ?? DISCOVERY_DEFAULTS.maxTokens,
      model.contextWindow ?? DISCOVERY_DEFAULTS.contextWindow,
    ),
  })) as ChatModelSpec[];
}

/** GET a JSON document, returning undefined on any failure. */
export async function fetchJsonSafe(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch = fetch,
): Promise<unknown> {
  try {
    const response = await fetchImpl(url, init);
    if (!response.ok) return undefined;
    return await response.json();
  } catch {
    return undefined;
  }
}
