/** Opt-in FreeAI coding route. The upstream model can change between calls. */
import { defineProvider, type ProviderSpec } from "../lib/registry/spec.ts";

export const FREEAI_PROVIDER = "freeai";

export function createFreeAISpec(): ProviderSpec {
  return defineProvider({
    id: FREEAI_PROVIDER,
    name: "FreeAI",
    baseUrl: "https://www.freeai.com/api/v1",
    api: "openai-completions",
    credential: { kind: "env", variable: "FREEAI_API_KEY" },
    enabled: (env) => env.PI_ENABLE_FREEAI === "1" && Boolean(env.FREEAI_API_KEY?.trim()),
    compat: {
      supportsDeveloperRole: false,
      supportsStore: false,
      supportsStrictMode: false,
      supportsUsageInStreaming: false,
      maxTokensField: "max_tokens",
    },
    models: [
      {
        type: "chat",
        id: "auto/coding:free",
        name: "FreeAI Auto Coding",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 8_192, // Client cap. The selected model's output limit can vary.
      },
    ],
  });
}
