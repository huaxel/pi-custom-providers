/**
 * CLIProxyAPI gateway provider spec.
 *
 * Registers a CLIProxyAPI instance once `CLIPROXYAPI_BASE_URL` names it.
 * Discovery reads the OpenAI-compatible `/v1/models` list and merges token
 * limits from the Gemini-style `/v1beta/models` endpoint when the gateway
 * serves it.
 */
import { defineProvider, type ProviderSpec } from "../lib/registry/spec.ts";
import {
  credentialKey,
  fetchJsonSafe,
  parseGeminiModelList,
  parseOpenAIModelList,
  toChatModelSpecs,
  type DiscoveredModel,
} from "../lib/registry/discovery.ts";
import type { RelayDeps } from "./litellm.ts";

export const CLIPROXYAPI_PROVIDER = "cliproxyapi";
export const CLIPROXYAPI_DEFAULT_BASE_URL = "http://localhost:8317/v1";

export function cliproxyBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.CLIPROXYAPI_BASE_URL?.trim() || CLIPROXYAPI_DEFAULT_BASE_URL).replace(/\/+$/, "");
}

function mergeGeminiLimits(
  listed: readonly DiscoveredModel[],
  gemini: readonly DiscoveredModel[],
): DiscoveredModel[] {
  if (gemini.length === 0) return [...listed];
  const limits = new Map(gemini.map((model) => [model.id, model]));
  const merged = listed.map((model) => {
    const extra = limits.get(model.id);
    if (!extra) return model;
    return {
      ...model,
      contextWindow: model.contextWindow ?? extra.contextWindow,
      maxTokens: model.maxTokens ?? extra.maxTokens,
    };
  });
  const known = new Set(merged.map((model) => model.id));
  for (const model of gemini) {
    if (!known.has(model.id)) merged.push(model);
  }
  return merged;
}

export function createCliProxyApiSpec(deps: RelayDeps = {}): ProviderSpec {
  const env = deps.env ?? process.env;
  const baseUrl = cliproxyBaseUrl(env);
  const fetchImpl = deps.fetch ?? fetch;
  return defineProvider({
    id: CLIPROXYAPI_PROVIDER,
    name: "CLIProxyAPI",
    baseUrl,
    api: "openai-completions",
    credential: { kind: "env", variable: "CLIPROXYAPI_API_KEY" },
    enabled: (current) => Boolean(current.CLIPROXYAPI_BASE_URL?.trim()),
    models: [],
    refreshModels: async (context) => {
      const key = credentialKey(context.credential, "CLIPROXYAPI_API_KEY", env);
      const headers = {
        accept: "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      };
      const init = { headers, signal: context.signal };
      const listed = parseOpenAIModelList(
        await fetchJsonSafe(`${baseUrl}/models`, init, fetchImpl),
      );
      const origin = baseUrl.replace(/\/v1$/, "");
      const gemini = parseGeminiModelList(
        await fetchJsonSafe(`${origin}/v1beta/models`, init, fetchImpl),
      );
      return toChatModelSpecs(mergeGeminiLimits(listed, gemini));
    },
  });
}
