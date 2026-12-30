/**
 * Cline and ClinePass provider specs.
 *
 * Verified against @maxpaulus/pi-cline: both use `https://api.cline.bot/api/v1`
 * with WorkOS device-code OAuth (`/login cline`, `/login cline-pass`) and
 * `Authorization: Bearer workos:…`. Catalogs come from
 * `GET /api/v1/ai/cline/recommended-models` (`recommended` + `free` for Cline,
 * `clinePass` for ClinePass); ClinePass also ships a bundled fallback catalog.
 *
 * Simplifications: no models.dev enrichment for the broader Cline catalog and
 * no `/cline-org` account switcher (login uses the account Cline returns).
 */
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  CLINE_API_BASE_URL,
  createClineLogin,
  createClineRefresh,
  getClineApiKey,
  clineHeaders,
  type ClineAuthDeps,
} from "../lib/cline-auth.ts";
import {
  createClineOrgCommand,
  createClineOrganizationSelection,
  createClinePersonalSelection,
} from "../lib/cline-account.ts";
import {
  getClinePromptCacheCompat,
  normalizeClinePromptCachePayload,
} from "../lib/cline-cache.ts";
import { fetchJsonSafe } from "../lib/registry/discovery.ts";
import { registerProviderSpec } from "../lib/registry/register.ts";
import { defineProvider, type ChatModelSpec, type ProviderSpec } from "../lib/registry/spec.ts";

export const CLINE_PROVIDER = "cline";
export const CLINE_PASS_PROVIDER = "cline-pass";
export const CLINE_BASE_URL = `${CLINE_API_BASE_URL}/api/v1`;
export const CLINE_RECOMMENDED_MODELS_URL = `${CLINE_API_BASE_URL}/api/v1/ai/cline/recommended-models`;

const DEFAULT_MODEL = {
  reasoning: false,
  input: ["text"] as ("text" | "image")[],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 128_000,
};

/** Bundled ClinePass catalog used when the live list is unavailable or empty. */
export const CLINE_PASS_MODELS: ChatModelSpec[] = [
  {
    id: "cline-pass/glm-5.2",
    name: "GLM-5.2",
    reasoning: true,
    input: ["text"],
    cost: { input: 0.9086, output: 2.8556, cacheRead: 0.16874, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 131_072,
  },
  {
    id: "cline-pass/kimi-k2.7-code",
    name: "Kimi K2.7 Code",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.74, output: 3.5, cacheRead: 0.15, cacheWrite: 0 },
    contextWindow: 262_144,
    maxTokens: 16_384,
  },
  {
    id: "cline-pass/deepseek-v4-pro",
    name: "DeepSeek V4 Pro",
    reasoning: true,
    input: ["text"],
    cost: { input: 0.435, output: 0.87, cacheRead: 0.003625, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 384_000,
  },
  {
    id: "cline-pass/deepseek-v4-flash",
    name: "DeepSeek V4 Flash",
    reasoning: true,
    input: ["text"],
    cost: { input: 0.09, output: 0.18, cacheRead: 0.018, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 16_384,
  },
  {
    id: "cline-pass/kimi-k2.6",
    name: "Kimi K2.6",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.66, output: 3.41, cacheRead: 0.14, cacheWrite: 0 },
    contextWindow: 262_144,
    maxTokens: 262_144,
  },
  {
    id: "cline-pass/mimo-v2.5-pro",
    name: "MiMo-V2.5-Pro",
    reasoning: true,
    input: ["text"],
    cost: { input: 0.435, output: 0.87, cacheRead: 0.0036, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 131_072,
  },
  {
    id: "cline-pass/mimo-v2.5",
    name: "MiMo-V2.5",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.105, output: 0.28, cacheRead: 0.028, cacheWrite: 0 },
    contextWindow: 32_000,
    maxTokens: 131_072,
  },
  {
    id: "cline-pass/minimax-m3",
    name: "MiniMax-M3",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0 },
    contextWindow: 524_288,
    maxTokens: 512_000,
  },
  {
    id: "cline-pass/qwen3.7-plus",
    name: "Qwen3.7 Plus",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.32, output: 1.28, cacheRead: 0.064, cacheWrite: 0.4 },
    contextWindow: 1_000_000,
    maxTokens: 65_536,
  },
  {
    id: "cline-pass/qwen3.7-max",
    name: "Qwen3.7 Max",
    reasoning: true,
    input: ["text"],
    cost: { input: 1.25, output: 3.75, cacheRead: 0.25, cacheWrite: 1.5625 },
    contextWindow: 1_000_000,
    maxTokens: 65_536,
  },
].map((model) => withClineCompat({ type: "chat" as const, ...model } as ChatModelSpec));

interface ClineModelEntry {
  id?: unknown;
  name?: unknown;
}

interface ClineModelsPayload {
  recommended?: ClineModelEntry[];
  free?: ClineModelEntry[];
  clinePass?: ClineModelEntry[];
}

function withClineCompat(model: ChatModelSpec): ChatModelSpec {
  const compat = getClinePromptCacheCompat(model.id, model.cost);
  return compat ? ({ ...model, compat: { ...model.compat, ...compat } } as ChatModelSpec) : model;
}

function entryModel(entry: ClineModelEntry): ChatModelSpec | undefined {
  const id = typeof entry.id === "string" ? entry.id.trim() : "";
  if (!id) return undefined;
  const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : id;
  return withClineCompat({ type: "chat" as const, id, name, ...DEFAULT_MODEL } as ChatModelSpec);
}

/** Cline catalog: recommended + free entries with conservative defaults. */
export function parseClineRecommendedModels(payload: unknown): ChatModelSpec[] {
  const body = (payload ?? {}) as ClineModelsPayload;
  const entries = [...(Array.isArray(body.recommended) ? body.recommended : []), ...(Array.isArray(body.free) ? body.free : [])];
  const models: ChatModelSpec[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const model = entry && typeof entry === "object" ? entryModel(entry) : undefined;
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  return models;
}

/** ClinePass catalog: live entries merged over the bundled catalog, else bundled. */
export function parseClinePassModels(payload: unknown): ChatModelSpec[] {
  const body = (payload ?? {}) as ClineModelsPayload;
  const entries = Array.isArray(body.clinePass) ? body.clinePass : [];
  if (entries.length === 0) return CLINE_PASS_MODELS;
  const bundled = new Map(CLINE_PASS_MODELS.map((model) => [model.id, model]));
  const models: ChatModelSpec[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const id = typeof entry?.id === "string" ? entry.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const known = bundled.get(id);
    const name =
      typeof entry.name === "string" && entry.name.trim()
        ? entry.name.trim()
        : (known?.name ?? id);
    models.push(
      withClineCompat(
        known
          ? ({ ...known, id, name } as ChatModelSpec)
          : ({ type: "chat" as const, id, name, ...DEFAULT_MODEL } as ChatModelSpec),
      ),
    );
  }
  return models;
}

const MODELS_DEV_URL = "https://models.dev/api.json";
const MODELS_DEV_CACHE_TTL_MS = 3 * 60 * 60 * 1000;

function userCacheDir(): string {
  if (process.env.XDG_CACHE_HOME) return process.env.XDG_CACHE_HOME;
  if (process.platform === "darwin") return join(homedir(), "Library", "Caches");
  if (process.platform === "win32") return process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
  return join(homedir(), ".cache");
}

export function defaultModelsDevCachePath(): string {
  return join(userCacheDir(), "pi", "extensions", "pi-cline", "models-dev.json");
}

interface ModelsDevModel {
  name?: string;
  tool_call?: boolean;
  reasoning?: boolean;
  release_date?: string;
  limit?: { context?: number; input?: number; output?: number };
  cost?: { input?: number; output?: number; cache_read?: number; cache_write?: number };
  modalities?: { input?: string[] };
  status?: string;
}

type ModelsDevPayload = Record<string, { models?: Record<string, ModelsDevModel> }>;

function numberOrDefault(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function maxInputTokens(limit: ModelsDevModel["limit"]): number {
  const contextLimit = limit?.context;
  const inputLimit = limit?.input;
  if (typeof contextLimit === "number" && typeof inputLimit === "number") {
    return Math.min(contextLimit, inputLimit);
  }
  return numberOrDefault(inputLimit ?? contextLimit, DEFAULT_MODEL.contextWindow);
}

function modelFromModelsDev(modelId: string, model: ModelsDevModel): ChatModelSpec {
  const inputModalities = new Set(model.modalities?.input ?? []);
  const contextWindow = numberOrDefault(model.limit?.context, maxInputTokens(model.limit));
  return withClineCompat({
    type: "chat" as const,
    id: modelId,
    name: model.name ?? modelId,
    reasoning: model.reasoning === true,
    input: inputModalities.has("image") ? (["text", "image"] as const) : (["text"] as const),
    cost: {
      input: numberOrDefault(model.cost?.input, 0),
      output: numberOrDefault(model.cost?.output, 0),
      cacheRead: numberOrDefault(model.cost?.cache_read, 0),
      cacheWrite: numberOrDefault(model.cost?.cache_write, 0),
    },
    contextWindow,
    maxTokens: Math.floor(numberOrDefault(model.limit?.output, DEFAULT_MODEL.maxTokens)),
  } as ChatModelSpec);
}

function isActiveToolModel(model: ModelsDevModel): boolean {
  return model.tool_call === true && model.status !== "deprecated";
}

function preferClineCanonicalIds(models: ChatModelSpec[]): ChatModelSpec[] {
  const ids = new Set(models.map((model) => model.id));
  return models.filter((model) => {
    if (!model.id.startsWith("z-ai/")) return true;
    return !ids.has(`zai/${model.id.slice("z-ai/".length)}`);
  });
}

/** Models.dev entries Cline exposes: active OpenRouter tools + Vercel `zai/*`, newest first. */
export function parseModelsDevClineModels(payload: unknown): ChatModelSpec[] {
  const catalog = (payload ?? {}) as ModelsDevPayload;
  const openRouter = Object.entries(catalog.openrouter?.models ?? {}).filter(([, model]) =>
    isActiveToolModel(model),
  );
  const vercelZai = Object.entries(catalog.vercel?.models ?? {}).filter(
    ([id, model]) => id.startsWith("zai/") && isActiveToolModel(model),
  );
  const sorted = [...openRouter, ...vercelZai].sort(([, a], [, b]) => {
    const aTime = Date.parse(a.release_date ?? "");
    const bTime = Date.parse(b.release_date ?? "");
    const aRank = Number.isNaN(aTime) ? Number.NEGATIVE_INFINITY : aTime;
    const bRank = Number.isNaN(bTime) ? Number.NEGATIVE_INFINITY : bTime;
    return bRank - aRank;
  });
  const canonical = preferClineCanonicalIds(sorted.map(([id, model]) => modelFromModelsDev(id, model)));
  const seen = new Set<string>();
  return canonical.filter((model) => {
    if (seen.has(model.id)) return false;
    seen.add(model.id);
    return true;
  });
}

async function readCachedModelsDev(cachePath: string): Promise<ModelsDevPayload | undefined> {
  try {
    const stats = await stat(cachePath);
    if (Date.now() - stats.mtimeMs > MODELS_DEV_CACHE_TTL_MS) return undefined;
    return JSON.parse(await readFile(cachePath, "utf8")) as ModelsDevPayload;
  } catch {
    return undefined;
  }
}

async function writeCachedModelsDev(cachePath: string, payload: ModelsDevPayload): Promise<void> {
  try {
    await mkdir(dirname(cachePath), { recursive: true });
    await writeFile(cachePath, JSON.stringify(payload));
  } catch {
    // Cache write failures are non-fatal.
  }
}

async function fetchModelsDevPayload(
  fetchImpl: typeof fetch,
  cachePath: string,
  signal?: AbortSignal,
): Promise<ModelsDevPayload | undefined> {
  const cached = await readCachedModelsDev(cachePath);
  if (cached) return cached;
  const response = await fetchImpl(MODELS_DEV_URL, {
    headers: { accept: "application/json" },
    signal,
  }).catch(() => undefined);
  if (!response?.ok) return undefined;
  const payload = (await response.json().catch(() => undefined)) as ModelsDevPayload | undefined;
  if (!payload) return undefined;
  await writeCachedModelsDev(cachePath, payload);
  return payload;
}

export interface ClineDeps extends ClineAuthDeps {
  env?: NodeJS.ProcessEnv;
  /** Override the models.dev cache path (tests). */
  modelsDevCachePath?: string;
}

function clineOAuth(deps: ClineDeps, name: string, kind: "cline" | "cline-pass"): ProviderSpec["oauth"] {
  const baseLogin = createClineLogin(deps);
  const selectAccount =
    kind === "cline"
      ? createClineOrganizationSelection(deps)
      : createClinePersonalSelection(deps);
  return {
    name,
    login: async (callbacks) => {
      const credentials = await baseLogin(callbacks);
      await selectAccount(credentials, callbacks);
      return credentials;
    },
    refreshToken: createClineRefresh(deps),
    getApiKey: getClineApiKey,
  };
}

function clinePromptCacheHook(): ProviderSpec["hooks"] {
  return {
    beforeProviderRequest: (event, ctx) => {
      if (ctx.model?.provider !== CLINE_PROVIDER && ctx.model?.provider !== CLINE_PASS_PROVIDER) {
        return undefined;
      }
      return normalizeClinePromptCachePayload(event.payload);
    },
  };
}

export function createClineSpec(deps: ClineDeps = {}): ProviderSpec {
  const fetchImpl = deps.fetch ?? fetch;
  const cachePath = deps.modelsDevCachePath ?? defaultModelsDevCachePath();
  return defineProvider({
    id: CLINE_PROVIDER,
    name: "Cline",
    baseUrl: CLINE_BASE_URL,
    api: "openai-completions",
    authHeader: true,
    headers: clineHeaders(),
    credential: { kind: "env", variable: "CLINE_API_KEY" },
    oauth: clineOAuth(deps, "Cline", "cline"),
    models: [],
    refreshModels: async (context) => {
      const [recommendedPayload, modelsDevPayload] = await Promise.all([
        fetchJsonSafe(
          CLINE_RECOMMENDED_MODELS_URL,
          { headers: { accept: "application/json" }, signal: context.signal },
          fetchImpl,
        ),
        fetchModelsDevPayload(fetchImpl, cachePath, context.signal),
      ]);
      const recommended = parseClineRecommendedModels(recommendedPayload);
      const catalog = parseModelsDevClineModels(modelsDevPayload);
      const byId = new Map<string, ChatModelSpec>();
      for (const model of [...recommended, ...catalog]) {
        byId.set(model.id, { ...byId.get(model.id), ...model } as ChatModelSpec);
      }
      return [...byId.values()];
    },
    commands: [
      {
        name: "cline-org",
        description: "Choose the active Cline organization/account",
        handler: createClineOrgCommand(deps),
      },
    ],
    hooks: clinePromptCacheHook(),
  });
}

export function createClinePassSpec(deps: ClineDeps = {}): ProviderSpec {
  const fetchImpl = deps.fetch ?? fetch;
  return defineProvider({
    id: CLINE_PASS_PROVIDER,
    name: "ClinePass",
    baseUrl: CLINE_BASE_URL,
    api: "openai-completions",
    authHeader: true,
    headers: clineHeaders(),
    credential: { kind: "env", variable: "CLINE_API_KEY" },
    oauth: clineOAuth(deps, "ClinePass", "cline-pass"),
    models: CLINE_PASS_MODELS,
    refreshModels: async (context) => {
      const payload = await fetchJsonSafe(
        CLINE_RECOMMENDED_MODELS_URL,
        { headers: { accept: "application/json" }, signal: context.signal },
        fetchImpl,
      );
      return parseClinePassModels(payload);
    },
    hooks: clinePromptCacheHook(),
    usage: { provider: CLINE_PASS_PROVIDER },
  });
}

export function createClineSpecs(deps: ClineDeps = {}): ProviderSpec[] {
  return [createClineSpec(deps), createClinePassSpec(deps)];
}

export function clineProviders(pi: ExtensionAPI): Promise<boolean[]> {
  return Promise.all(createClineSpecs().map((spec) => registerProviderSpec(pi, spec)));
}
