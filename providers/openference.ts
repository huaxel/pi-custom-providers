/**
 * Openference provider spec.
 *
 * OpenAI-compatible proxy at https://api.openference.com/v1. Auth is the
 * `openference` stored credential (`/login openference`) or
 * `OPENFERENCE_API_KEY`. Discovery reads `GET /v1/models`, which reports
 * context length, max output, and reasoning efforts but no prices; models
 * report $0 unless pricing appears in the payload.
 */
import { defineProvider, type ChatModelSpec, type ProviderSpec } from "../lib/registry/spec.ts";
import { credentialKey, fetchJsonSafe } from "../lib/registry/discovery.ts";

export const OPENFERENCE_PROVIDER = "openference";
export const OPENFERENCE_BASE_URL = "https://api.openference.com/v1";

export interface OpenferenceDeps {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

interface OpenferenceModelItem {
  id?: unknown;
  name?: unknown;
  context_length?: unknown;
  max_output_tokens?: unknown;
  reasoning?: { supported_efforts?: unknown } | null;
  modalities?: { input?: unknown };
}

function positive(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function parseOpenferenceCatalog(payload: unknown): ChatModelSpec[] {
  const data = (payload as { data?: unknown } | undefined)?.data;
  if (!Array.isArray(data)) return [];
  const models: ChatModelSpec[] = [];
  const seen = new Set<string>();
  for (const entry of data) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as OpenferenceModelItem;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const efforts = Array.isArray(item.reasoning?.supported_efforts)
      ? item.reasoning!.supported_efforts.filter((value): value is string => typeof value === "string")
      : undefined;
    const modalities = Array.isArray(item.modalities?.input)
      ? item.modalities!.input!.filter((value): value is string => typeof value === "string")
      : undefined;
    const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
    const contextWindow = positive(item.context_length) ?? 128_000;
    const maxTokens = Math.min(positive(item.max_output_tokens) ?? 16_384, contextWindow);
    models.push({
      type: "chat" as const,
      id,
      name,
      reasoning: (efforts?.length ?? 0) > 0,
      input: modalities?.includes("image") ? (["text", "image"] as const) : (["text"] as const),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow,
      maxTokens,
    } as ChatModelSpec);
  }
  return models;
}

export function createOpenferenceSpec(deps: OpenferenceDeps = {}): ProviderSpec {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetch ?? fetch;
  return defineProvider({
    id: OPENFERENCE_PROVIDER,
    name: "Openference",
    baseUrl: OPENFERENCE_BASE_URL,
    api: "openai-completions",
    credential: { kind: "env", variable: "OPENFERENCE_API_KEY" },
    models: [],
    refreshModels: async (context) => {
      const key = credentialKey(context.credential, "OPENFERENCE_API_KEY", env);
      const payload = await fetchJsonSafe(
        `${OPENFERENCE_BASE_URL}/models`,
        {
          headers: {
            accept: "application/json",
            ...(key ? { authorization: `Bearer ${key}` } : {}),
          },
          signal: context.signal,
        },
        fetchImpl,
      );
      return parseOpenferenceCatalog(payload);
    },
    usage: { provider: OPENFERENCE_PROVIDER },
  });
}
