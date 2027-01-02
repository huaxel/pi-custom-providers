/** Opt-in Devstral route with a fixed catalog and no background requests. */
import { defineProvider, type ProviderSpec } from "../lib/registry/spec.ts";

export const CHEAPER_INFERENCE_PROVIDER = "cheaper-inference";

export function createCheaperInferenceSpec(): ProviderSpec {
  return defineProvider({
    id: CHEAPER_INFERENCE_PROVIDER,
    name: "Cheaper Inference",
    baseUrl: "https://api.cheaperinference.com/v1",
    api: "openai-completions",
    credential: { kind: "env", variable: "CHEAPER_INFERENCE_API_KEY" },
    enabled: (env) =>
      env.PI_ENABLE_CHEAPER_INFERENCE === "1" && Boolean(env.CHEAPER_INFERENCE_API_KEY?.trim()),
    headers: { "x-ci-model-lock": "1" },
    compat: {
      supportsDeveloperRole: false,
      supportsStore: false,
      supportsStrictMode: false,
      supportsUsageInStreaming: true,
      maxTokensField: "max_tokens",
    },
    models: [
      {
        type: "chat",
        id: "devstral-2-123b",
        name: "Devstral 2 123B",
        reasoning: false,
        input: ["text"],
        // USD per million tokens, public model catalog on 2026-12-31.
        cost: { input: 0.28, output: 1.4, cacheRead: 0.028, cacheWrite: 0.462 },
        contextWindow: 256_000,
        maxTokens: 32_000,
      },
    ],
  });
}
