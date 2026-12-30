/**
 * Umans provider spec.
 *
 * Speaks the Anthropic Messages API against the Umans Code gateway
 * (`https://api.code.umans.ai`, override with `UMANS_BASE_URL`). The gateway's
 * `GET /v1/models/info` is public and reports per-model limits, vision support
 * (`true` or `"via-handoff"`), and reasoning effort levels; those map onto
 * Pi's `thinkingLevelMap` and adaptive-thinking compatibility.
 *
 * Auth is the `umans` stored credential (`/login umans`) or `UMANS_API_KEY`.
 * A static catalog from the public model list keeps the provider usable when
 * discovery is unreachable. `UMANS_BUDGET_THINKING=1` opts out of adaptive
 * thinking; `UMANS_DISABLE=1` skips registration.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";

import { fetchJsonSafe } from "../lib/registry/discovery.ts";
import { registerProviderSpec } from "../lib/registry/register.ts";
import { defineProvider, type ChatModelSpec, type ProviderSpec } from "../lib/registry/spec.ts";

export const UMANS_PROVIDER = "umans";
export const UMANS_DEFAULT_BASE_URL = "https://api.code.umans.ai";
export const UMANS_API_KEY_ENV = "UMANS_API_KEY";

export interface UmansDeps {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

interface UmansReasoningInfo {
  supported?: boolean;
  can_disable?: boolean;
  levels?: string[];
  default_level?: string;
}

interface UmansCapabilities {
  max_completion_tokens?: number;
  recommended_max_tokens?: number;
  context_window?: number;
  supports_vision?: boolean | "via-handoff";
  supports_tools?: boolean;
  reasoning?: UmansReasoningInfo;
}

export interface UmansModelInfo {
  name?: string;
  display_name?: string;
  deprecation?: unknown;
  capabilities?: UmansCapabilities;
}

/** Static catalog from the public model list, used when discovery is unreachable. */
export const UMANS_STATIC_CATALOG: Record<string, UmansModelInfo> = {
  "umans-kimi-k2.6": {
    name: "umans-kimi-k2.6",
    display_name: "Umans Kimi K2.6",
    capabilities: {
      max_completion_tokens: 262144,
      recommended_max_tokens: 32768,
      context_window: 262144,
      supports_vision: true,
      supports_tools: true,
      reasoning: {
        supported: true,
        can_disable: true,
        levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
        default_level: "medium",
      },
    },
  },
  "umans-kimi-k2.7": {
    name: "umans-kimi-k2.7",
    display_name: "Umans Kimi K2.7 Code",
    capabilities: {
      max_completion_tokens: 262144,
      recommended_max_tokens: 32768,
      context_window: 262144,
      supports_vision: true,
      supports_tools: true,
      reasoning: {
        supported: true,
        can_disable: false,
        levels: ["minimal", "low", "medium", "high", "xhigh", "max"],
        default_level: "medium",
      },
    },
  },
  "umans-glm-5.1": {
    name: "umans-glm-5.1",
    display_name: "Umans GLM 5.1",
    capabilities: {
      max_completion_tokens: 131072,
      recommended_max_tokens: 131071,
      context_window: 202752,
      supports_vision: "via-handoff",
      supports_tools: true,
      reasoning: {
        supported: true,
        can_disable: true,
        levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
        default_level: "medium",
      },
    },
  },
  "umans-deepseek-v4-flash-0731": {
    name: "umans-deepseek-v4-flash-0731",
    display_name: "Umans DeepSeek V4 Flash",
    capabilities: {
      max_completion_tokens: 393216,
      recommended_max_tokens: 393215,
      context_window: 1048576,
      supports_vision: false,
      supports_tools: true,
      reasoning: {
        supported: true,
        can_disable: true,
        levels: ["none", "low", "high", "max"],
        default_level: "low",
      },
    },
  },
  "umans-glm-5.2": {
    name: "umans-glm-5.2",
    display_name: "Umans GLM 5.2",
    capabilities: {
      max_completion_tokens: 131072,
      recommended_max_tokens: 131071,
      context_window: 405504,
      supports_vision: "via-handoff",
      supports_tools: true,
      reasoning: {
        supported: true,
        can_disable: true,
        levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
        default_level: "medium",
      },
    },
  },
  "umans-coder": {
    name: "umans-coder",
    display_name: "Umans Coder",
    capabilities: {
      max_completion_tokens: 262144,
      recommended_max_tokens: 32768,
      context_window: 262144,
      supports_vision: true,
      supports_tools: true,
      reasoning: {
        supported: true,
        can_disable: false,
        levels: ["minimal", "low", "medium", "high", "xhigh", "max"],
        default_level: "medium",
      },
    },
  },
  "umans-flash": {
    name: "umans-flash",
    display_name: "Umans Flash",
    capabilities: {
      max_completion_tokens: 262144,
      recommended_max_tokens: 32768,
      context_window: 262144,
      supports_vision: true,
      supports_tools: true,
      reasoning: {
        supported: true,
        can_disable: true,
        levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
        default_level: "medium",
      },
    },
  },
  "umans-qwen3.6-35b-a3b": {
    name: "umans-qwen3.6-35b-a3b",
    display_name: "Umans Qwen3.6 35B A3B",
    capabilities: {
      max_completion_tokens: 262144,
      recommended_max_tokens: 32768,
      context_window: 262144,
      supports_vision: true,
      supports_tools: true,
      reasoning: {
        supported: true,
        can_disable: true,
        levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
        default_level: "medium",
      },
    },
  },
};

/** Resolve an output budget that never hits the gateway's hard cap (>= cap is rejected). */
export function safeMaxTokens(recommended?: number, cap?: number): number {
  const fallback = 32768;
  let value = typeof recommended === "number" && recommended > 0 ? recommended : fallback;
  if (typeof cap === "number" && cap > 0) value = Math.min(value, cap - 1);
  return Math.max(value, 1);
}

export function toThinkingLevelMap(
  info: UmansModelInfo,
): NonNullable<ChatModelSpec["thinkingLevelMap"]> {
  const reasoning = info.capabilities?.reasoning;
  if (!reasoning?.supported) return {};
  const levels = new Set(reasoning.levels ?? []);
  const map: Record<string, string | null> = {
    off: reasoning.can_disable && levels.has("none") ? "none" : null,
    minimal: levels.has("minimal") ? "minimal" : null,
    low: levels.has("low") ? "low" : null,
    medium: levels.has("medium") ? "medium" : null,
    high: levels.has("high") ? "high" : null,
    xhigh: levels.has("max") ? "max" : levels.has("xhigh") ? "xhigh" : null,
  };
  return map as NonNullable<ChatModelSpec["thinkingLevelMap"]>;
}

/** Convert the `/v1/models/info` catalog into Pi chat models. */
export function toUmansModels(
  catalog: Record<string, UmansModelInfo>,
  options: { budgetThinking?: boolean } = {},
): ChatModelSpec[] {
  return Object.entries(catalog)
    .filter(([, info]) => !info?.deprecation)
    .map(([id, info]) => {
      const capabilities = info.capabilities ?? {};
      const reasoning = capabilities.reasoning;
      const vision = capabilities.supports_vision;
      const supported = reasoning?.supported === true;
      return {
        type: "chat" as const,
        id,
        name: info.display_name || info.name || id,
        reasoning: supported,
        thinkingLevelMap: toThinkingLevelMap(info),
        input: vision === true || vision === "via-handoff" ? (["text", "image"] as const) : (["text"] as const),
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: capabilities.context_window || 262144,
        maxTokens: safeMaxTokens(
          capabilities.recommended_max_tokens,
          capabilities.max_completion_tokens,
        ),
        compat: {
          forceAdaptiveThinking: supported && !options.budgetThinking,
          // Adaptive thinking returns thinking blocks without a valid signature;
          // Umans accepts empty-signature thinking, and preserving it avoids
          // corrupting replayed context.
          allowEmptySignature: true,
        },
      } as ChatModelSpec;
    });
}

/** Parse `GET /v1/models/info`: a flat object keyed by model id. */
export function parseUmansCatalog(payload: unknown): Record<string, UmansModelInfo> | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const entries = Object.entries(payload as Record<string, unknown>);
  if (entries.length === 0) return undefined;
  for (const [, value] of entries) {
    if (!value || typeof value !== "object") return undefined;
    if (typeof (value as UmansModelInfo).capabilities !== "object") return undefined;
  }
  return payload as Record<string, UmansModelInfo>;
}

export function umansBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.UMANS_BASE_URL?.trim() || UMANS_DEFAULT_BASE_URL).replace(/\/+$/, "");
}

export function createUmansSpec(deps: UmansDeps = {}): ProviderSpec {
  const env = deps.env ?? process.env;
  const baseUrl = umansBaseUrl(env);
  const fetchImpl = deps.fetch ?? fetch;
  const budgetThinking = env.UMANS_BUDGET_THINKING === "1";

  const login = async (callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> => {
    const key = (
      await callbacks.onPrompt({ message: "Enter your Umans API key:" })
    ).trim();
    if (!key) throw new Error("Umans API key is required");
    return { refresh: key, access: key, expires: Date.now() + 100 * 365 * 24 * 60 * 60 * 1000 };
  };

  return defineProvider({
    id: UMANS_PROVIDER,
    name: "Umans",
    baseUrl,
    api: "anthropic-messages",
    authHeader: true,
    credential: { kind: "env", variable: UMANS_API_KEY_ENV },
    enabled: (current) => current.UMANS_DISABLE !== "1",
    oauth: {
      name: "Umans",
      login,
      refreshToken: (credentials) => Promise.resolve(credentials),
      getApiKey: (credentials) => credentials.access,
    },
    models: toUmansModels(UMANS_STATIC_CATALOG, { budgetThinking }),
    refreshModels: async (context) => {
      const payload = await fetchJsonSafe(
        `${baseUrl}/v1/models/info`,
        { headers: { accept: "application/json" }, signal: context.signal },
        fetchImpl,
      );
      const catalog = parseUmansCatalog(payload);
      if (!catalog) return toUmansModels(UMANS_STATIC_CATALOG, { budgetThinking });
      return toUmansModels(catalog, { budgetThinking });
    },
    usage: { provider: UMANS_PROVIDER },
  });
}

export default function umansProvider(pi: ExtensionAPI): Promise<boolean> {
  return registerProviderSpec(pi, createUmansSpec());
}
