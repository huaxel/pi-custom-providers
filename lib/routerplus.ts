/**
 * RouterPlus provider for Pi.
 *
 * Registers RouterPlus's OpenAI-compatible endpoint
 * (https://api.routerplus.com/v1/chat/completions) as the "routerplus"
 * provider and discovers its chat catalog from RouterPlus's public metadata:
 *
 * - https://app.routerplus.com/api/models.json — chat IDs, limits, prices
 * - https://api.routerplus.com/v1/models — input modalities (needs the key)
 *
 * Discovery never blocks startup: the static fallback model is registered
 * immediately, Pi's cached catalog is restored offline, and a stale/missing
 * catalog is fetched only when Pi performs its background network refresh.
 *
 * Usage:
 *   export ROUTERPLUS_API_KEY=rpa_...
 *   /model routerplus/deepseek/deepseek-v4.1-flash-1214
 *
 * Optional env:
 *   ROUTERPLUS_BASE_URL  override the endpoint (default https://api.routerplus.com/v1)
 */

export const ROUTERPLUS_PROVIDER = "routerplus";
export const ROUTERPLUS_BASE_URL = "https://api.routerplus.com/v1";
export const ROUTERPLUS_CATALOG_URL = "https://app.routerplus.com/api/models.json";
export const ROUTERPLUS_MODEL_ID = "deepseek/deepseek-v4.1-flash-1214";
export const ROUTERPLUS_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;

export type RouterPlusInput = "text" | "image";

export interface RouterPlusModel {
  type: "chat";
  id: string;
  name: string;
  reasoning: boolean;
  input: RouterPlusInput[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
}

/** Used before any catalog exists, or when discovery fails. */
export const FALLBACK_MODELS: readonly RouterPlusModel[] = [
  {
    type: "chat",
    id: ROUTERPLUS_MODEL_ID,
    name: "DeepSeek V4.1 Flash 1214",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.14, output: 0.22, cacheRead: 0.006, cacheWrite: 0 },
    contextWindow: 1_040_000,
    maxTokens: 943_718,
  },
];

export function routerplusBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.ROUTERPLUS_BASE_URL?.trim().replace(/\/+$/, "");
  return override || ROUTERPLUS_BASE_URL;
}

function finiteNumber(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function positiveNumber(value: unknown, fallback: number): number {
  const parsed = finiteNumber(value, fallback);
  return parsed > 0 ? parsed : fallback;
}

/** GET /v1/key: the virtual key's label, e.g. "DeepSeek Pass". */
export function parseKeyLabel(payload: unknown): string | undefined {
  const label = (payload as { data?: { label?: unknown } } | null)?.data?.label;
  return typeof label === "string" && label.trim() ? label.trim() : undefined;
}

/**
 * A Pass key only pays for the models its pass covers; every other catalog
 * model is admitted by the gateway and then refused with 429
 * insufficient_quota, so advertising them only produces failures.
 */
export function isPassKeyLabel(label: string | undefined): boolean {
  return typeof label === "string" && /pass/i.test(label);
}

/**
 * Ids GET /v1/usage shows billed to a pass (a price_snapshot_id starting with
 * "pass:"). Empty when the window holds no pass activity, which callers read
 * as "coverage unknown" and fail open on.
 */
export function passBilledModelIds(usage: unknown): string[] {
  const passBilled = new Set<string>();
  const attempts = (usage as { recent_attempts?: unknown } | null)?.recent_attempts;
  if (Array.isArray(attempts)) {
    for (const entry of attempts) {
      if (!entry || typeof entry !== "object") continue;
      const attempt = entry as { model?: unknown; price_snapshot_id?: unknown };
      if (typeof attempt.model !== "string") continue;
      const price = attempt.price_snapshot_id;
      if (typeof price === "string" && price.startsWith("pass:")) passBilled.add(attempt.model);
    }
  }
  return [...passBilled];
}

/** Parse GET /v1/models architecture input modalities into Pi's text/image set. */
export function parseInputModalities(payload: unknown): Map<string, RouterPlusInput[]> {
  const result = new Map<string, RouterPlusInput[]>();
  const data = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return result;
  for (const entry of data) {
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as { id?: unknown; architecture?: { input_modalities?: unknown } };
    if (typeof raw.id !== "string" || !raw.id.trim()) continue;
    const modalities = raw.architecture?.input_modalities;
    if (!Array.isArray(modalities)) continue;
    const input: RouterPlusInput[] = modalities.includes("image") ? ["text", "image"] : ["text"];
    result.set(raw.id.trim(), input);
  }
  return result;
}

/** Parse the public RouterPlus catalog into Pi chat model definitions. */
export function parseRouterPlusCatalog(
  payload: unknown,
  inputModalities: ReadonlyMap<string, RouterPlusInput[]> = new Map(),
): RouterPlusModel[] {
  const models = (payload as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) return [];
  const result: RouterPlusModel[] = [];
  const seen = new Set<string>();
  for (const entry of models) {
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as Record<string, unknown>;
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    const outputs = Array.isArray(raw.output_modalities) ? raw.output_modalities : [];
    if (!id || seen.has(id) || !outputs.includes("text")) continue;
    seen.add(id);
    const contextWindow = positiveNumber(raw.context_length, 128_000);
    const maxTokens = Math.min(
      positiveNumber(raw.max_output_tokens, 16_384),
      contextWindow,
    );
    const pricing = (raw.pricing_usd_per_million ?? {}) as Record<string, unknown>;
    const displayName = typeof raw.display_name === "string" ? raw.display_name.trim() : "";
    result.push({
      type: "chat",
      id,
      name: displayName || id,
      // Keep the original model's reasoning metadata: the catalog does not
      // expose a reasoning capability field.
      reasoning: id === ROUTERPLUS_MODEL_ID || raw.reasoning === true,
      input: inputModalities.get(id) ?? ["text"],
      cost: {
        input: finiteNumber(pricing.prompt, 0),
        output: finiteNumber(pricing.completion, 0),
        cacheRead: finiteNumber(pricing.cached_prompt, 0),
        cacheWrite: finiteNumber(pricing.cache_write, 0),
      },
      contextWindow,
      maxTokens,
    });
  }
  return result;
}

export function toStoredModel(model: RouterPlusModel, baseUrl: string): RouterPlusModel & {
  provider: string;
  api: "openai-completions";
  baseUrl: string;
} {
  return {
    ...model,
    provider: ROUTERPLUS_PROVIDER,
    api: "openai-completions",
    baseUrl,
  };
}

export function fromStoredModel(raw: unknown): RouterPlusModel | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const model = raw as Partial<RouterPlusModel>;
  if (model.type !== "chat" || typeof model.id !== "string" || !model.id.trim()) return undefined;
  const input: RouterPlusInput[] = Array.isArray(model.input)
    ? model.input.filter((value): value is RouterPlusInput => value === "text" || value === "image")
    : ["text"];
  if (!input.includes("text")) input.unshift("text");
  return {
    type: "chat",
    id: model.id,
    name: typeof model.name === "string" && model.name.trim() ? model.name : model.id,
    reasoning: model.reasoning === true,
    input,
    cost: {
      input: finiteNumber(model.cost?.input, 0),
      output: finiteNumber(model.cost?.output, 0),
      cacheRead: finiteNumber(model.cost?.cacheRead, 0),
      cacheWrite: finiteNumber(model.cost?.cacheWrite, 0),
    },
    contextWindow: positiveNumber(model.contextWindow, 128_000),
    maxTokens: positiveNumber(model.maxTokens, 16_384),
  };
}

export interface RouterPlusDeps {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}
