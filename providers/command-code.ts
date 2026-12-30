/**
 * Command Code provider spec.
 *
 * Mirrors the official provider's verified routing: the catalog at
 * `GET https://api.commandcode.ai/provider/v1/models` reports each model's
 * supported endpoints, and each model is pinned to the API that serves it —
 * Claude on Anthropic Messages (`/provider`), GPT on OpenAI Responses
 * (`/provider/v1`), everything else on OpenAI Chat Completions (`/provider/v1`).
 *
 * The endpoint returns no prices, so models report $0 unless the API starts
 * sending `pricing` (read when present). `CMD_ZDR=1` adds the zero-data-
 * retention header to every model; `CMD_MODELS_URL` overrides discovery.
 */
import { defineProvider, type ChatModelSpec, type ProviderSpec } from "../lib/registry/spec.ts";
import { fetchJsonSafe } from "../lib/registry/discovery.ts";

export const COMMAND_CODE_PROVIDER = "command-code";
export const COMMAND_CODE_BASE_URL = "https://api.commandcode.ai/provider";
export const COMMAND_CODE_OPENAI_BASE_URL = `${COMMAND_CODE_BASE_URL}/v1`;
export const COMMAND_CODE_MODELS_URL = `${COMMAND_CODE_OPENAI_BASE_URL}/models`;

const FALLBACK_CONTEXT_WINDOW = 131_072;
const FALLBACK_MAX_TOKENS = 32_768;
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const FAMILIES: { match: RegExp; reasoning: boolean; vision: boolean }[] = [
  { match: /^claude-/, reasoning: true, vision: true },
  { match: /^gpt-/, reasoning: true, vision: true },
  { match: /^google\//, reasoning: true, vision: true },
];

/** Claude models that reject the budget thinking form and require adaptive thinking. */
const ADAPTIVE_THINKING = /(opus[-.](4[-.]6|4[-.]7|4[-.]8|5)|sonnet[-.](4[-.]6|5)|fable[-.]5|mythos[-.]5)/;

export interface CommandCodeDeps {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

interface CommandCodeModelItem {
  id?: unknown;
  name?: unknown;
  context_length?: unknown;
  supported_endpoints?: unknown;
  pricing?: Record<string, unknown>;
  max_output_tokens?: unknown;
  modalities?: { input?: unknown };
  reasoning?: unknown;
}

function numberOr(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function price(value: unknown): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

/** Convert one catalog entry into a Pi chat model, or undefined when no route fits. */
export function toCommandCodeModel(
  item: CommandCodeModelItem,
  options: { zdr?: boolean } = {},
): ChatModelSpec | undefined {
  const id = typeof item.id === "string" ? item.id.trim() : "";
  if (!id) return undefined;
  const endpoints = Array.isArray(item.supported_endpoints)
    ? item.supported_endpoints.filter((value): value is string => typeof value === "string")
    : [];
  const api = endpoints.includes("/messages")
    ? "anthropic-messages"
    : endpoints.includes("/responses") && id.startsWith("gpt-")
      ? "openai-responses"
      : endpoints.includes("/chat/completions")
        ? "openai-completions"
        : endpoints.includes("/responses")
          ? "openai-responses"
          : undefined;
  if (!api) return undefined;

  const family = FAMILIES.find((entry) => entry.match.test(id));
  const modalities = Array.isArray(item.modalities?.input)
    ? item.modalities!.input!.filter((value): value is string => typeof value === "string")
    : undefined;
  const vision = modalities ? modalities.includes("image") : (family?.vision ?? false);
  const reasoning =
    typeof item.reasoning === "boolean" ? item.reasoning : (family?.reasoning ?? true);
  const pricing = item.pricing && typeof item.pricing === "object" ? item.pricing : undefined;
  const compat: ChatModelSpec["compat"] =
    api === "openai-completions"
      ? { supportsDeveloperRole: false, maxTokensField: "max_tokens" }
      : api === "anthropic-messages" && ADAPTIVE_THINKING.test(id)
        ? { forceAdaptiveThinking: true }
        : undefined;

  const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
  return {
    type: "chat" as const,
    id,
    name,
    api,
    baseUrl: api === "anthropic-messages" ? COMMAND_CODE_BASE_URL : COMMAND_CODE_OPENAI_BASE_URL,
    reasoning,
    input: vision ? (["text", "image"] as const) : (["text"] as const),
    cost: pricing
      ? {
          input: price(pricing.input),
          output: price(pricing.output),
          cacheRead: price(pricing.cache_read),
          cacheWrite: price(pricing.cache_write),
        }
      : NO_COST,
    contextWindow: numberOr(item.context_length, FALLBACK_CONTEXT_WINDOW),
    maxTokens: numberOr(item.max_output_tokens, FALLBACK_MAX_TOKENS),
    ...(compat ? { compat } : {}),
    ...(options.zdr ? { headers: { "x-cmd-zdr": "1" } } : {}),
  } as ChatModelSpec;
}

export function parseCommandCodeCatalog(
  payload: unknown,
  options: { zdr?: boolean } = {},
): ChatModelSpec[] {
  const data = (payload as { data?: unknown } | undefined)?.data;
  if (!Array.isArray(data)) return [];
  const models: ChatModelSpec[] = [];
  const seen = new Set<string>();
  for (const entry of data) {
    if (!entry || typeof entry !== "object") continue;
    const model = toCommandCodeModel(entry as CommandCodeModelItem, options);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  return models;
}

export function createCommandCodeSpec(deps: CommandCodeDeps = {}): ProviderSpec {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetch ?? fetch;
  return defineProvider({
    id: COMMAND_CODE_PROVIDER,
    name: "Command Code",
    baseUrl: COMMAND_CODE_OPENAI_BASE_URL,
    api: "openai-completions",
    credential: {
      kind: "config",
      resolve: (current) =>
        current.CMD_API_KEY?.trim()
          ? "$CMD_API_KEY"
          : current.COMMAND_CODE_API_KEY?.trim()
            ? "$COMMAND_CODE_API_KEY"
            : "$CMD_API_KEY",
    },
    models: [],
    refreshModels: async (context) => {
      const url = env.CMD_MODELS_URL?.trim() || COMMAND_CODE_MODELS_URL;
      const payload = await fetchJsonSafe(url, { signal: context.signal }, fetchImpl);
      return parseCommandCodeCatalog(payload, { zdr: env.CMD_ZDR === "1" });
    },
    usage: { provider: "commandcode" },
  });
}
