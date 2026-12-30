// Gateway relay specs: LiteLLM, CLIProxyAPI, and a generic OpenAI-compatible
// endpoint. Each is one spec; discovery and metadata parsing live in shared
// helpers.
import assert from "node:assert/strict";

import { registerProviderSpec } from "../lib/registry/register.ts";
import {
  parseGeminiModelList,
  parseLiteLlmModelInfo,
  parseOpenAIModelList,
} from "../lib/registry/discovery.ts";
import { createCliProxyApiSpec } from "../providers/cliproxyapi.ts";
import { createLiteLlmSpec } from "../providers/litellm.ts";
import { createOpenAICompatibleSpec } from "../providers/openai-compatible.ts";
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
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

await runTests(
  {
    "discovery parsers normalize OpenAI, LiteLLM, and Gemini shapes": async () => {
      const openai = parseOpenAIModelList({
        data: [
          {
            id: "m1",
            context_length: 32000,
            max_completion_tokens: 4096,
            architecture: { input_modalities: ["text", "image"] },
            supports_reasoning: true,
          },
          { id: "m1", context_length: 1 },
          { id: "" },
          { id: "m2", pricing_usd_per_million: { prompt: 0.5, completion: 1.5 } },
        ],
      });
      assert.equal(openai.length, 2, "duplicates and empty ids dropped");
      assert.equal(openai[0].contextWindow, 32000);
      assert.equal(openai[0].maxTokens, 4096);
      assert.equal(openai[0].vision, true);
      assert.equal(openai[0].reasoning, true);
      assert.deepEqual(openai[1].cost, { input: 0.5, output: 1.5, cacheRead: 0, cacheWrite: 0 });

      const litellm = parseLiteLlmModelInfo({
        data: [
          {
            model_name: "gpt-5",
            litellm_params: { model: "openai/gpt-5" },
            model_info: {
              max_input_tokens: 200000,
              max_output_tokens: 32000,
              input_cost_per_token: 0.000001,
              output_cost_per_token: 0.000004,
              supports_vision: true,
            },
          },
        ],
      });
      assert.equal(litellm[0].id, "gpt-5");
      assert.equal(litellm[0].name, "openai/gpt-5");
      assert.deepEqual(litellm[0].cost, { input: 1, output: 4, cacheRead: 0, cacheWrite: 0 });

      const gemini = parseGeminiModelList({
        models: [
          {
            name: "models/gemini-2.5-pro",
            inputTokenLimit: 1_000_000,
            outputTokenLimit: 65_536,
            supportedGenerationMethods: ["generateContent"],
          },
          {
            name: "models/embedding-1",
            supportedGenerationMethods: ["embedContent"],
          },
        ],
      });
      assert.deepEqual(
        gemini.map((model) => model.id),
        ["gemini-2.5-pro"],
        "non-generateContent entries are skipped",
      );
    },

    "the generic relay stays off until a base URL is configured": async () => {
      const { pi, providers } = fakePi();
      const spec = createOpenAICompatibleSpec({ env: {} });
      assert.equal(await registerProviderSpec(pi, spec, {}), false);
      assert.equal(providers.length, 0);
    },

    "the generic relay registers from env and discovers /models": async () => {
      const env = {
        OPENAI_COMPATIBLE_BASE_URL: "https://relay.example/v1/",
        OPENAI_COMPATIBLE_API_KEY: "relay-key",
        OPENAI_COMPATIBLE_NAME: "Relay",
      };
      const requests = [];
      const fetchImpl = async (url, init) => {
        requests.push({ url: String(url), headers: init.headers });
        return jsonResponse({
          data: [
            {
              id: "relay-model",
              context_length: 32000,
              max_completion_tokens: 4096,
              architecture: { input_modalities: ["text", "image"] },
              supports_reasoning: true,
            },
          ],
        });
      };
      const { pi, providers } = fakePi();
      await registerProviderSpec(pi, createOpenAICompatibleSpec({ env, fetch: fetchImpl }), env);
      assert.equal(providers.length, 1);
      assert.equal(providers[0].id, "openai-compatible");
      assert.equal(providers[0].config.name, "Relay");
      assert.equal(providers[0].config.baseUrl, "https://relay.example/v1");
      assert.equal(providers[0].config.apiKey, "$OPENAI_COMPATIBLE_API_KEY");

      const models = await providers[0].config.refreshModels(refreshContext());
      assert.equal(requests.length, 1);
      assert.equal(requests[0].url, "https://relay.example/v1/models");
      assert.equal(requests[0].headers.authorization, "Bearer relay-key");
      assert.deepEqual(models.map((model) => model.id), ["relay-model"]);
      assert.equal(models[0].contextWindow, 32000);
      assert.equal(models[0].maxTokens, 4096);
      assert.deepEqual(models[0].input, ["text", "image"]);
      assert.equal(models[0].reasoning, true);
    },

    "LiteLLM prefers /model/info and falls back to /models": async () => {
      const env = { LITELLM_BASE_URL: "http://litellm.local:4000/v1/" };
      const urls = [];
      const infoFetch = async (url) => {
        urls.push(String(url));
        return jsonResponse({
          data: [
            {
              model_name: "gpt-5",
              model_info: {
                max_input_tokens: 200000,
                max_output_tokens: 32000,
                input_cost_per_token: 0.000001,
                output_cost_per_token: 0.000004,
                supports_vision: true,
              },
            },
          ],
        });
      };
      const { pi, providers } = fakePi();
      await registerProviderSpec(pi, createLiteLlmSpec({ env, fetch: infoFetch }), env);
      assert.equal(providers[0].id, "litellm");
      assert.equal(providers[0].config.baseUrl, "http://litellm.local:4000/v1");
      let models = await providers[0].config.refreshModels(refreshContext());
      assert.deepEqual(urls, ["http://litellm.local:4000/v1/model/info"]);
      assert.equal(models[0].id, "gpt-5");
      assert.equal(models[0].contextWindow, 200000);
      assert.equal(models[0].maxTokens, 32000);
      assert.deepEqual(models[0].input, ["text", "image"]);
      assert.deepEqual(models[0].cost, { input: 1, output: 4, cacheRead: 0, cacheWrite: 0 });

      const fallbackUrls = [];
      const listFetch = async (url) => {
        fallbackUrls.push(String(url));
        if (String(url).endsWith("/model/info")) return jsonResponse({}, 404);
        return jsonResponse({ data: [{ id: "plain-model" }] });
      };
      const second = fakePi();
      await registerProviderSpec(second.pi, createLiteLlmSpec({ env, fetch: listFetch }), env);
      models = await second.providers[0].config.refreshModels(refreshContext());
      assert.deepEqual(fallbackUrls, [
        "http://litellm.local:4000/v1/model/info",
        "http://litellm.local:4000/v1/models",
      ]);
      assert.deepEqual(models.map((model) => model.id), ["plain-model"]);
      assert.equal(models[0].contextWindow, 128_000);
      assert.equal(models[0].maxTokens, 16_384);
    },

    "CLIProxyAPI merges Gemini token limits onto the OpenAI model list": async () => {
      const env = { CLIPROXYAPI_BASE_URL: "http://localhost:8317/v1" };
      const fetchImpl = async (url) => {
        if (String(url).endsWith("/v1/models")) {
          return jsonResponse({ data: [{ id: "gemini-2.5-pro" }, { id: "claude-x" }] });
        }
        return jsonResponse({
          models: [
            {
              name: "models/gemini-2.5-pro",
              inputTokenLimit: 1_000_000,
              outputTokenLimit: 65_536,
              supportedGenerationMethods: ["generateContent"],
            },
          ],
        });
      };
      const { pi, providers } = fakePi();
      await registerProviderSpec(pi, createCliProxyApiSpec({ env, fetch: fetchImpl }), env);
      assert.equal(providers[0].id, "cliproxyapi");
      const models = await providers[0].config.refreshModels(refreshContext());
      const gemini = models.find((model) => model.id === "gemini-2.5-pro");
      const claude = models.find((model) => model.id === "claude-x");
      assert.equal(gemini.contextWindow, 1_000_000);
      assert.equal(gemini.maxTokens, 65_536);
      assert.equal(claude.contextWindow, 128_000);
      assert.equal(claude.maxTokens, 16_384);
    },
  },
  { name: "gateway relays" },
);
