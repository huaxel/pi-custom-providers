/**
 * Synthetic provider spec.
 *
 * OpenAI-compatible endpoint at https://api.synthetic.new/openai/v1. Auth is
 * the `synthetic` stored credential (`/login synthetic`) or
 * `SYNTHETIC_API_KEY`. Discovery reads `GET /openai/v1/models`, which reports
 * modalities, limits, and per-million prices as strings.
 */
import { defineProvider, type ChatModelSpec, type ProviderSpec } from "../lib/registry/spec.ts";
import { credentialKey, fetchJsonSafe } from "../lib/registry/discovery.ts";

export const SYNTHETIC_PROVIDER = "synthetic";
export const SYNTHETIC_BASE_URL = "https://api.synthetic.new/openai/v1";

export interface SyntheticDeps {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

interface SyntheticModelItem {
  id?: unknown;
  name?: unknown;
  input_modalities?: unknown;
  context_length?: unknown;
  max_output_length?: unknown;
  pricing?: { prompt?: unknown; completion?: unknown; input_cache_reads?: unknown; input_cache_writes?: unknown } | null;
  supported_features?: unknown;
}

function positive(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** Prices arrive as strings like "$0.50"; extract the numeric per-million rate. */
export function parsePrice(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value !== "string") return 0;
  const match = value.match(/\$?(\d+\.?\d*)/);
  return match ? Number(match[1]) || 0 : 0;
}

export function parseSyntheticCatalog(payload: unknown): ChatModelSpec[] {
  const data = (payload as { data?: unknown } | undefined)?.data;
  if (!Array.isArray(data)) return [];
  const models: ChatModelSpec[] = [];
  const seen = new Set<string>();
  for (const entry of data) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as SyntheticModelItem;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const modalities = Array.isArray(item.input_modalities)
      ? item.input_modalities.filter((value): value is string => typeof value === "string")
      : [];
    const features = Array.isArray(item.supported_features)
      ? item.supported_features.filter((value): value is string => typeof value === "string")
      : [];
    const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
    const contextWindow = positive(item.context_length) ?? 128_000;
    const maxTokens = Math.min(positive(item.max_output_length) ?? 16_384, contextWindow);
    models.push({
      type: "chat" as const,
      id,
      name,
      reasoning: features.includes("reasoning"),
      input: modalities.includes("image") ? (["text", "image"] as const) : (["text"] as const),
      cost: {
        input: parsePrice(item.pricing?.prompt),
        output: parsePrice(item.pricing?.completion),
        cacheRead: parsePrice(item.pricing?.input_cache_reads),
        cacheWrite: parsePrice(item.pricing?.input_cache_writes),
      },
      contextWindow,
      maxTokens,
    } as ChatModelSpec);
  }
  return models;
}

export function createSyntheticSpec(deps: SyntheticDeps = {}): ProviderSpec {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetch ?? fetch;
  return defineProvider({
    id: SYNTHETIC_PROVIDER,
    name: "Synthetic",
    baseUrl: SYNTHETIC_BASE_URL,
    api: "openai-completions",
    credential: { kind: "env", variable: "SYNTHETIC_API_KEY" },
    models: [],
    refreshModels: async (context) => {
      const key = credentialKey(context.credential, "SYNTHETIC_API_KEY", env);
      const payload = await fetchJsonSafe(
        `${SYNTHETIC_BASE_URL}/models`,
        {
          headers: {
            accept: "application/json",
            ...(key ? { authorization: `Bearer ${key}` } : {}),
          },
          signal: context.signal,
        },
        fetchImpl,
      );
      return parseSyntheticCatalog(payload);
    },
    usage: { provider: SYNTHETIC_PROVIDER },
  });
}
