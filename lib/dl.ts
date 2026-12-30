import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Registers Directionally Local's (dl's) plan models as a normal Pi provider,
 * so plain `pi` can use dl without `dl pi`.
 *
 * Reads the key dl saved at sign-in (`${XDG_CONFIG_HOME:-~/.config}/directionallylocal/dl-key.json`),
 * or DL_API_KEY / DL_BASE_URL for headless use, asks GET /v1/models which models
 * the key may use, and registers them under `dl/<model id>`. The request shape
 * (compat flags, harness header, session affinity) mirrors what `dl pi` sets up.
 * Run `dl login` then `/dl-relogin` to refresh the key without restarting Pi.
 */
export const PROVIDER_ID = "dl";
export const DEFAULT_MODEL_ID = "deepseek/deepseek-v4.1-flash-1214";
export const DEFAULT_BASE_URL = "https://api.dl.new";
export const MODELS_TIMEOUT_MS = 4_000;
export const USAGE_TIMEOUT_MS = 10_000;
/** HTTP statuses that mean the user's own provider hit a usage or rate limit. */
export const LIMIT_STATUSES = [402, 429];

/** Verified request/response differences of dl's OpenAI-compatible endpoint (from `dl pi`). */
export const PI_COMPAT = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: true,
  supportsUsageInStreaming: true,
  maxTokensField: "max_tokens",
  sendSessionAffinityHeaders: true,
  sessionAffinityFormat: "openrouter",
  promptCacheKeyMode: "disabled",
} as const;

const FAST_PLAN_NAMES: Record<string, string> = {
  fast20: "Fast $20",
  fast60: "Fast $60",
  fast129: "Fast $129",
  fast500: "Fast $500",
};

const KNOWN_MODEL_NAMES: Record<string, string> = {
  [DEFAULT_MODEL_ID]: "DeepSeek V4.1 Flash 1214",
  "deepseek/deepseek-v4.1-flash-ultrafast": "DeepSeek V4.1 Flash Ultra Fast",
  "moonshotai/kimi-k3.1-pro": "Kimi K3.1",
  "tencent/hy4-flash": "Hy4 Flash",
  "z-ai/glm-5.3-flash": "GLM 5.3 Flash",
};

export interface DlKey {
  readonly key: string;
  readonly baseUrl: string;
  readonly plan: string | null;
}

export interface DlModel {
  readonly id: string;
  readonly name?: string;
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly vision: boolean;
}

/** Used when GET /v1/models can't be read: the free-tier model every plan has. */
export const FALLBACK_MODELS: readonly DlModel[] = [
  {
    id: DEFAULT_MODEL_ID,
    name: "DeepSeek V4.1 Flash 1214",
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    vision: true,
  },
];

export interface FetchDeps {
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface DlExtensionDeps extends FetchDeps {
  readonly keyPath?: string;
  /** Environment to read DL_API_KEY / DL_BASE_URL from (defaults to process.env). */
  readonly env?: NodeJS.ProcessEnv;
}

/** Where dl stores its sign-in key. */
export function dlKeyPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const configHome = env.XDG_CONFIG_HOME?.trim() || join(env.HOME || home, ".config");
  return join(configHome, "directionallylocal", "dl-key.json");
}

function normalizeOrigin(raw: string): string | undefined {
  if (!/^https?:\/\/\S+$/i.test(raw)) return undefined;
  return raw.replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** Read dl's saved key; undefined when absent, unreadable, or not a dl key file. */
export async function readDlKey(path: string = dlKeyPath()): Promise<DlKey | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!parsed || typeof parsed !== "object") return undefined;
    const value = parsed as { key?: unknown; baseUrl?: unknown; plan?: unknown };
    if (typeof value.key !== "string" || !value.key.trim()) return undefined;
    const baseUrl =
      typeof value.baseUrl === "string" ? normalizeOrigin(value.baseUrl.trim()) : undefined;
    const plan = typeof value.plan === "string" && value.plan.trim() ? value.plan.trim() : null;
    return { key: value.key.trim(), baseUrl: baseUrl ?? DEFAULT_BASE_URL, plan };
  } catch {
    return undefined;
  }
}

/** Credential supplied through the environment, for headless use without a dl sign-in file. */
export function envDlKey(
  env: NodeJS.ProcessEnv = process.env,
  baseUrl?: string,
): DlKey | undefined {
  const key = env.DL_API_KEY?.trim();
  if (!key) return undefined;
  return { key, baseUrl: baseUrl ?? DEFAULT_BASE_URL, plan: null };
}

/**
 * Prefer the key written by `dl login`; fall back to DL_API_KEY / DL_BASE_URL.
 * The file wins so an old exported env var never masks a fresh sign-in.
 * DL_BASE_URL, when valid, overrides the origin for either source.
 */
export async function readDlCredential(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DlKey | undefined> {
  const baseUrl = normalizeOrigin(env.DL_BASE_URL?.trim() ?? "");
  const saved = await readDlKey(path);
  if (saved) return { ...saved, baseUrl: baseUrl ?? saved.baseUrl };
  return envDlKey(env, baseUrl);
}

/** "Free", "Plus", "Starter", "Fast $20", … (mirrors dl's plan naming). */
export function planName(plan: string | null | undefined): string {
  if (!plan) return "Free";
  const fast = FAST_PLAN_NAMES[plan.toLowerCase()];
  if (fast) return fast;
  return plan.slice(0, 1).toUpperCase() + plan.slice(1);
}

/**
 * Pi treats `apiKey` as a config value: a leading `!` runs a shell command and
 * `$NAME` interpolates an environment variable. A saved dl key is always a
 * literal, so escape both forms before handing it to Pi.
 */
export function escapeLiteralApiKey(key: string): string {
  // Replacement strings treat `$$` as one literal dollar; use a function to emit two.
  const escapedDollars = key.replace(/\$/g, () => "$$");
  return escapedDollars.startsWith("!") ? `$!${escapedDollars.slice(1)}` : escapedDollars;
}

/** Provider heading in /model: "dl" on Free, "dl (Plus)" on a paid plan. */
export function providerName(plan: string | null | undefined): string {
  const name = planName(plan);
  return name.toLowerCase() === "free" ? "dl" : `dl (${name})`;
}

export function planModelName(model: DlModel): string {
  return KNOWN_MODEL_NAMES[model.id] ?? model.name ?? model.id;
}

export function modelLabel(model: DlModel, plan: string | null | undefined): string {
  return `dl / ${planModelName(model)} (${planName(plan)})`;
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Prefer the free default model for limit fallback; fall back to the first listed model. */
export function pickFallbackTarget(models: readonly DlModel[]): DlModel | undefined {
  return models.find((model) => model.id === DEFAULT_MODEL_ID) ?? models[0];
}

/** Parse the service's GET /v1/models response into model metadata. */
export function parseModels(payload: unknown): DlModel[] {
  if (!payload || typeof payload !== "object") return [];
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  const models: DlModel[] = [];
  for (const entry of data) {
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as {
      id?: unknown;
      name?: unknown;
      context_window?: unknown;
      max_output_tokens?: unknown;
      vision?: unknown;
    };
    if (typeof raw.id !== "string" || !raw.id.trim()) continue;
    models.push({
      id: raw.id.trim(),
      ...(typeof raw.name === "string" && raw.name.trim() ? { name: raw.name.trim() } : {}),
      contextWindow: positiveNumber(raw.context_window, 128_000),
      maxTokens: positiveNumber(raw.max_output_tokens, 16_384),
      vision: raw.vision === true,
    });
  }
  return models;
}

/** Ask dl which models this key may use. Empty array when the service refuses or lists none. */
export async function fetchDlModels(
  origin: string,
  key: string,
  deps: FetchDeps = {},
  signal?: AbortSignal,
): Promise<DlModel[]> {
  const call = deps.fetch ?? fetch;
  const timeout = AbortSignal.timeout(deps.timeoutMs ?? MODELS_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await call(`${origin}/v1/models`, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${key}`,
      "x-dl-harness": "pi",
    },
    redirect: "error",
    signal: combined,
  });
  if (!response.ok) return [];
  return parseModels(await response.json().catch(() => undefined));
}

export function compactTokens(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

/** Ask dl for the subscription's weekly budget state. */
export async function fetchDlUsage(
  origin: string,
  key: string,
  deps: FetchDeps = {},
  signal?: AbortSignal,
): Promise<unknown | undefined> {
  const call = deps.fetch ?? fetch;
  const timeout = AbortSignal.timeout(deps.timeoutMs ?? USAGE_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await call(`${origin}/v1/usage`, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${key}`,
      "x-dl-harness": "pi",
    },
    redirect: "error",
    signal: combined,
  });
  if (!response.ok) return undefined;
  return await response.json().catch(() => undefined);
}

/** Whether a dl /v1/usage payload reports no remaining weekly budget. */
export function dlBudgetExhausted(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const budget = (payload as { budget?: unknown }).budget;
  if (!budget || typeof budget !== "object") return false;
  const value = budget as { left?: unknown; sharePct?: unknown; usedShare?: unknown };
  if (typeof value.left === "number" && Number.isFinite(value.left) && value.left <= 0) return true;
  const pct =
    typeof value.sharePct === "number"
      ? value.sharePct
      : typeof value.usedShare === "number"
        ? value.usedShare * 100
        : undefined;
  return typeof pct === "number" && Number.isFinite(pct) && pct >= 100;
}

/** One-line summary of remaining subscription budget, for a Pi notification. */
export function formatUsage(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const value = payload as {
    plan?: unknown;
    resetsAt?: unknown;
    budget?: { left?: unknown; sharePct?: unknown; usedShare?: unknown };
  };
  const budget = value.budget;
  if (!budget || typeof budget !== "object") return undefined;
  const left = typeof budget.left === "number" && Number.isFinite(budget.left) ? budget.left : undefined;
  const rawPct =
    typeof budget.sharePct === "number"
      ? budget.sharePct
      : typeof budget.usedShare === "number"
        ? budget.usedShare * 100
        : undefined;
  if (left === undefined || rawPct === undefined) return undefined;

  const plan = typeof value.plan === "string" && value.plan.trim() ? planName(value.plan.trim()) : "dl";
  const pct = Math.round(rawPct);
  let reset = "";
  if (typeof value.resetsAt === "string") {
    const date = new Date(value.resetsAt);
    if (!Number.isNaN(date.getTime())) {
      reset = ` · resets ${date.toLocaleString(undefined, {
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
      })}`;
    }
  }
  return `${plan} · ${compactTokens(left)} left this week (${pct}% used)${reset}`;
}

/** A model definition for Pi's legacy `ProviderConfig`. */
export function modelDefinition(model: DlModel, plan: string | null | undefined) {
  const input: ("text" | "image")[] = model.vision ? ["text", "image"] : ["text"];
  return {
    type: "chat" as const,
    id: model.id,
    name: modelLabel(model, plan),
    reasoning: true,
    input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    compat: { ...PI_COMPAT },
  };
}

