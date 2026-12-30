/**
 * Generic OpenAI-compatible relay provider spec.
 *
 * Covers gateways that expose `GET /models` and need no custom protocol
 * (NewAPI, OneAPI, Ollama, vLLM, llama.cpp, reverse proxies). Registration is
 * opt-in through `OPENAI_COMPATIBLE_BASE_URL`; the display name comes from
 * `OPENAI_COMPATIBLE_NAME` and the key from `OPENAI_COMPATIBLE_API_KEY`.
 */
import { defineProvider, type ProviderSpec } from "../lib/registry/spec.ts";
import {
  credentialKey,
  fetchJsonSafe,
  parseOpenAIModelList,
  toChatModelSpecs,
} from "../lib/registry/discovery.ts";
import type { RelayDeps } from "./litellm.ts";

export const OPENAI_COMPATIBLE_PROVIDER = "openai-compatible";

export function openAICompatibleBaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.OPENAI_COMPATIBLE_BASE_URL?.trim();
  return raw ? raw.replace(/\/+$/, "") : undefined;
}

export function createOpenAICompatibleSpec(deps: RelayDeps = {}): ProviderSpec {
  const env = deps.env ?? process.env;
  const baseUrl = openAICompatibleBaseUrl(env);
  const fetchImpl = deps.fetch ?? fetch;
  const configuredName = env.OPENAI_COMPATIBLE_NAME?.trim();
  return defineProvider({
    id: OPENAI_COMPATIBLE_PROVIDER,
    name: configuredName || "OpenAI-compatible",
    baseUrl,
    api: "openai-completions",
    credential: { kind: "env", variable: "OPENAI_COMPATIBLE_API_KEY" },
    enabled: (current) => Boolean(current.OPENAI_COMPATIBLE_BASE_URL?.trim()),
    models: [],
    refreshModels: async (context) => {
      if (!baseUrl) return [];
      const key = credentialKey(context.credential, "OPENAI_COMPATIBLE_API_KEY", env);
      const headers = {
        accept: "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      };
      const payload = await fetchJsonSafe(
        `${baseUrl}/models`,
        { headers, signal: context.signal },
        fetchImpl,
      );
      return toChatModelSpecs(parseOpenAIModelList(payload));
    },
  });
}
