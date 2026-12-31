// Provider specs verified against upstream sources: Command Code (mixed routes),
// Openference, Synthetic and opt-in gateways. Each discovery payload is the shape the provider
// documents.
import assert from "node:assert/strict";

import { probeProvider } from "../lib/registry/doctor.ts";
import { registerProviderSpec } from "../lib/registry/register.ts";
import { providerSpecs } from "../providers/index.ts";
import {
  COMMAND_CODE_BASE_URL,
  COMMAND_CODE_OPENAI_BASE_URL,
  createCommandCodeSpec,
  parseCommandCodeCatalog,
} from "../providers/command-code.ts";
import {
  OPENFERENCE_BASE_URL,
  createOpenferenceSpec,
  parseOpenferenceCatalog,
} from "../providers/openference.ts";
import {
  SYNTHETIC_BASE_URL,
  createSyntheticSpec,
  parsePrice,
  parseSyntheticCatalog,
} from "../providers/synthetic.ts";
import { runTests } from "./harness.mjs";

function fakePi() {
  const providers = [];
  return {
    providers,
    pi: {
      registerProvider(id, config) {
        providers.push({ id, config });
      },
      registerCommand() {},
      on() {},
    },
  };
}

function refreshContext() {
  return {
    allowNetwork: true,
    signal: new AbortController().signal,
    credential: undefined,
    publish: async () => true,
  };
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

await runTests(
  {
    "hosted gateways require their own opt-in and use only their provider's key": async () => {
      const specs = providerSpecs();
      const env = {
        CHEAPER_INFERENCE_API_KEY: "paid-key",
        FREEAI_API_KEY: "free-key",
        OPENAI_API_KEY: "unrelated",
        OPENAI_COMPATIBLE_BASE_URL: "https://unused.invalid",
      };
      for (const [id, flag, variable, baseUrl, modelId] of [
        ["cheaper-inference", "PI_ENABLE_CHEAPER_INFERENCE", "CHEAPER_INFERENCE_API_KEY",
          "https://api.cheaperinference.com/v1", "devstral-2-123b"],
        ["freeai", "PI_ENABLE_FREEAI", "FREEAI_API_KEY",
          "https://www.freeai.com/api/v1", "auto/coding:free"],
      ]) {
        const spec = specs.find((candidate) => candidate.id === id);
        assert.ok(spec);
        const { pi, providers } = fakePi();
        assert.equal(await registerProviderSpec(pi, spec, env), false);
        const enabled = { ...env, [flag]: "1" };
        assert.equal(await registerProviderSpec(pi, spec, { ...enabled, [variable]: " " }), false);
        assert.equal(await registerProviderSpec(pi, spec, enabled), true);
        assert.equal(providers.length, 1);
        const { config } = providers[0];
        assert.equal(config.api, "openai-completions");
        assert.equal(config.apiKey, `$${variable}`);
        assert.equal(config.baseUrl, baseUrl);
        assert.equal(config.refreshModels, undefined);
        assert.deepEqual(config.models.map((model) => model.id), [modelId]);
        const [model] = config.models;
        assert.equal(model.compat.maxTokensField, "max_tokens");
        assert.equal(model.compat.supportsUsageInStreaming, id === "cheaper-inference");
        assert.equal(model.compat.supportsDeveloperRole, false);
        assert.equal(model.compat.supportsStrictMode, false);
        assert.equal(model.compat.supportsStore, false);
        assert.equal(config.headers?.["x-ci-model-lock"], id === "cheaper-inference" ? "1" : undefined);

        const requests = [];
        await probeProvider({
          id, name: config.name, auth: { configured: true }, models: config.models,
          resolveAuth: async () => ({ ok: true, baseUrl: config.baseUrl, apiKey: env[config.apiKey.slice(1)] }),
        }, {
          fetch: async (url, init) => {
            requests.push([url, init.headers.authorization]);
            return jsonResponse({ data: [{ id: modelId }] });
          },
        });
        assert.deepEqual(requests, [[`${baseUrl}/models`, `Bearer ${env[variable]}`]]);
      }
    },

    "Command Code routes each model to the API that serves it": async () => {
      const models = parseCommandCodeCatalog({
        data: [
          { id: "claude-sonnet-5", supported_endpoints: ["/messages"], context_length: 200000 },
          { id: "gpt-5", supported_endpoints: ["/responses"] },
          {
            id: "glm-5.2",
            supported_endpoints: ["/chat/completions"],
            context_length: 131072,
            pricing: { input: 1, output: 2, cache_read: 0.1 },
          },
          { id: "unknown-route", supported_endpoints: [] },
        ],
      });
      assert.equal(models.length, 3, "models without a supported route are dropped");

      const claude = models.find((model) => model.id === "claude-sonnet-5");
      assert.equal(claude.api, "anthropic-messages");
      assert.equal(claude.baseUrl, COMMAND_CODE_BASE_URL);
      assert.equal(claude.reasoning, true);
      assert.deepEqual(claude.input, ["text", "image"]);
      assert.equal(claude.compat.forceAdaptiveThinking, true);

      const gpt = models.find((model) => model.id === "gpt-5");
      assert.equal(gpt.api, "openai-responses");
      assert.equal(gpt.baseUrl, COMMAND_CODE_OPENAI_BASE_URL);

      const glm = models.find((model) => model.id === "glm-5.2");
      assert.equal(glm.api, "openai-completions");
      assert.equal(glm.baseUrl, COMMAND_CODE_OPENAI_BASE_URL);
      assert.deepEqual(glm.compat, { supportsDeveloperRole: false, maxTokensField: "max_tokens" });
      assert.deepEqual(glm.cost, { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 });
      assert.equal(glm.reasoning, true, "reasoning defaults on until the API says otherwise");

      const zdr = parseCommandCodeCatalog(
        { data: [{ id: "glm-5.2", supported_endpoints: ["/chat/completions"] }] },
        { zdr: true },
      );
      assert.deepEqual(zdr[0].headers, { "x-cmd-zdr": "1" });
    },

    "Command Code registers with env or /login and uses CMD_MODELS_URL": async () => {
      const env = { CMD_API_KEY: "cmd-key", CMD_MODELS_URL: "https://staging.example/models" };
      const requests = [];
      const fetchImpl = async (url) => {
        requests.push(String(url));
        return jsonResponse({ data: [{ id: "claude-opus-4.6", supported_endpoints: ["/messages"] }] });
      };
      const { pi, providers } = fakePi();
      await registerProviderSpec(pi, createCommandCodeSpec({ env, fetch: fetchImpl }), env);
      assert.equal(providers[0].id, "command-code");
      assert.equal(providers[0].config.apiKey, "$CMD_API_KEY");
      assert.equal(providers[0].config.baseUrl, COMMAND_CODE_OPENAI_BASE_URL);
      const models = await providers[0].config.refreshModels(refreshContext());
      assert.deepEqual(requests, ["https://staging.example/models"]);
      assert.equal(models[0].id, "claude-opus-4.6");
      assert.equal(models[0].api, "anthropic-messages");

      const onlyCommandCode = fakePi();
      await registerProviderSpec(
        onlyCommandCode.pi,
        createCommandCodeSpec({ env: { COMMAND_CODE_API_KEY: "k" } }),
        { COMMAND_CODE_API_KEY: "k" },
      );
      assert.equal(onlyCommandCode.providers[0].config.apiKey, "$COMMAND_CODE_API_KEY");

      const noEnv = fakePi();
      await registerProviderSpec(noEnv.pi, createCommandCodeSpec({ env: {} }), {});
      assert.equal(noEnv.providers.length, 1, "registers without env so /login works");
      assert.equal(noEnv.providers[0].config.apiKey, "$CMD_API_KEY");
    },

    "Openference discovers models with limits and reasoning efforts": async () => {
      const models = parseOpenferenceCatalog({
        data: [
          {
            id: "GLM-5.2",
            context_length: 200000,
            max_output_tokens: 32000,
            reasoning: { supported_efforts: ["low", "high"] },
          },
          { id: "deepseek-v4", max_output_tokens: 999999, modalities: { input: ["text", "image"] } },
        ],
      });
      assert.equal(models[0].reasoning, true);
      assert.equal(models[0].contextWindow, 200000);
      assert.equal(models[0].maxTokens, 32000);
      assert.equal(models[1].reasoning, false);
      assert.equal(models[1].maxTokens, 128000, "maxTokens clamps to context window");
      assert.deepEqual(models[1].input, ["text", "image"]);

      const env = { OPENFERENCE_API_KEY: "of-key" };
      const requests = [];
      const { pi, providers } = fakePi();
      await registerProviderSpec(
        pi,
        createOpenferenceSpec({
          env,
          fetch: async (url, init) => {
            requests.push({ url: String(url), auth: init.headers.authorization });
            return jsonResponse({ data: [{ id: "GLM-5.2", context_length: 100000 }] });
          },
        }),
        env,
      );
      assert.equal(providers[0].config.baseUrl, OPENFERENCE_BASE_URL);
      const discovered = await providers[0].config.refreshModels(refreshContext());
      assert.deepEqual(requests, [{ url: `${OPENFERENCE_BASE_URL}/models`, auth: "Bearer of-key" }]);
      assert.equal(discovered[0].contextWindow, 100000);
    },

    "Synthetic parses string prices, modalities, and features": async () => {
      assert.equal(parsePrice("$0.50"), 0.5);
      assert.equal(parsePrice("1.25"), 1.25);
      assert.equal(parsePrice("free"), 0);

      const models = parseSyntheticCatalog({
        data: [
          {
            id: "syn:large:text",
            name: "syn:large:text",
            input_modalities: ["text"],
            context_length: 524288,
            max_output_length: 65536,
            pricing: {
              prompt: "$0.50",
              completion: "$1.50",
              input_cache_reads: "$0.05",
              input_cache_writes: "$0.10",
            },
            supported_features: ["reasoning", "tools"],
          },
          {
            id: "syn:large:vision",
            input_modalities: ["text", "image"],
            context_length: 524288,
            max_output_length: 65536,
            pricing: null,
          },
        ],
      });
      assert.equal(models[0].reasoning, true);
      assert.deepEqual(models[0].cost, { input: 0.5, output: 1.5, cacheRead: 0.05, cacheWrite: 0.1 });
      assert.equal(models[0].contextWindow, 524288);
      assert.equal(models[0].maxTokens, 65536);
      assert.deepEqual(models[1].input, ["text", "image"]);
      assert.equal(models[1].reasoning, false);

      const env = { SYNTHETIC_API_KEY: "syn-key" };
      const requests = [];
      const { pi, providers } = fakePi();
      await registerProviderSpec(
        pi,
        createSyntheticSpec({
          env,
          fetch: async (url, init) => {
            requests.push({ url: String(url), auth: init.headers.authorization });
            return jsonResponse({ data: [{ id: "syn:small:text", context_length: 100000 }] });
          },
        }),
        env,
      );
      assert.equal(providers[0].config.baseUrl, SYNTHETIC_BASE_URL);
      const discovered = await providers[0].config.refreshModels(refreshContext());
      assert.deepEqual(requests, [{ url: `${SYNTHETIC_BASE_URL}/models`, auth: "Bearer syn-key" }]);
      assert.equal(discovered[0].id, "syn:small:text");
    },
  },
  { name: "verified providers" },
);
