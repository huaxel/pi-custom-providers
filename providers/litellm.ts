/**
 * LiteLLM proxy provider spec.
 *
 * Registers a self-hosted LiteLLM gateway once `LITELLM_BASE_URL` names it.
 * Discovery reads `/model/info` (per-model limits and prices) and falls back to
 * `/models` for proxies that only forward the OpenAI list.
 */
import { defineProvider, type ProviderSpec } from "../lib/registry/spec.ts";
import {
  credentialKey,
  fetchJsonSafe,
  parseLiteLlmModelInfo,
  parseOpenAIModelList,
  toChatModelSpecs,
} from "../lib/registry/discovery.ts";

export const LITELLM_PROVIDER = "litellm";
export const LITELLM_DEFAULT_BASE_URL = "http://localhost:4000/v1";

export interface RelayDeps {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export function litellmBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.LITELLM_BASE_URL?.trim() || LITELLM_DEFAULT_BASE_URL).replace(/\/+$/, "");
}

export function createLiteLlmSpec(deps: RelayDeps = {}): ProviderSpec {
  const env = deps.env ?? process.env;
  const baseUrl = litellmBaseUrl(env);
  const fetchImpl = deps.fetch ?? fetch;
  return defineProvider({
    id: LITELLM_PROVIDER,
    name: "LiteLLM",
    baseUrl,
    api: "openai-completions",
    credential: { kind: "env", variable: "LITELLM_API_KEY" },
    enabled: (current) => Boolean(current.LITELLM_BASE_URL?.trim()),
    models: [],
    refreshModels: async (context) => {
      const key = credentialKey(context.credential, "LITELLM_API_KEY", env);
      const headers = {
        accept: "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      };
      const init = { headers, signal: context.signal };
      const info = await fetchJsonSafe(`${baseUrl}/model/info`, init, fetchImpl);
      let discovered = parseLiteLlmModelInfo(info);
      if (discovered.length === 0) {
        const list = await fetchJsonSafe(`${baseUrl}/models`, init, fetchImpl);
        discovered = parseOpenAIModelList(list);
      }
      return toChatModelSpecs(discovered);
    },
    usage: { provider: LITELLM_PROVIDER },
  });
}
