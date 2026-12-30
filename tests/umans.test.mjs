// Umans provider spec: Anthropic Messages endpoint, /v1/models/info discovery,
// effort-level thinking maps, and adaptive-thinking compat.
import assert from "node:assert/strict";

import { registerProviderSpec } from "../lib/registry/register.ts";
import {
  UMANS_DEFAULT_BASE_URL,
  UMANS_STATIC_CATALOG,
  createUmansSpec,
  parseUmansCatalog,
  safeMaxTokens,
  toThinkingLevelMap,
  toUmansModels,
} from "../providers/umans.ts";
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

await runTests(
  {
    "static catalog maps capabilities to Pi models": async () => {
      const models = toUmansModels(UMANS_STATIC_CATALOG);
      assert.equal(models.length, 8);
      const kimi = models.find((model) => model.id === "umans-kimi-k2.7");
      assert.equal(kimi.name, "Umans Kimi K2.7 Code");
      assert.equal(kimi.reasoning, true);
      assert.deepEqual(kimi.thinkingLevelMap, {
        off: null,
        minimal: "minimal",
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "max",
      });
      assert.equal(kimi.compat.forceAdaptiveThinking, true);
      assert.equal(kimi.compat.allowEmptySignature, true);
      assert.deepEqual(kimi.input, ["text", "image"]);

      const glm = models.find((model) => model.id === "umans-glm-5.2");
      assert.deepEqual(glm.input, ["text", "image"], "via-handoff counts as vision");
      assert.equal(glm.contextWindow, 405504);

      const deepseek = models.find((model) => model.id === "umans-deepseek-v4-flash-0731");
      assert.deepEqual(deepseek.thinkingLevelMap, {
        off: "none",
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: "max",
      });
      assert.equal(deepseek.maxTokens, 393215, "budget stays below max_completion_tokens");
    },

    "thinking map and max tokens handle edge cases": async () => {
      assert.deepEqual(
        toThinkingLevelMap({ capabilities: { reasoning: { supported: false } } }),
        {},
      );
      assert.deepEqual(
        toThinkingLevelMap({
          capabilities: {
            reasoning: { supported: true, can_disable: false, levels: ["xhigh"] },
          },
        }),
        { off: null, minimal: null, low: null, medium: null, high: null, xhigh: "xhigh" },
      );
      assert.equal(safeMaxTokens(undefined, undefined), 32768);
      assert.equal(safeMaxTokens(400000, 393216), 393215);
      assert.equal(safeMaxTokens(1000, 131072), 1000);
      assert.equal(safeMaxTokens(1, 2), 1);

      const budget = toUmansModels(UMANS_STATIC_CATALOG, { budgetThinking: true });
      assert.equal(budget[0].compat.forceAdaptiveThinking, false);
    },

    "catalog parsing rejects wrapper shapes and drops deprecated models": async () => {
      assert.equal(parseUmansCatalog(null), undefined);
      assert.equal(parseUmansCatalog([]), undefined);
      assert.equal(parseUmansCatalog({ data: [{ capabilities: {} }] }), undefined);
      assert.equal(parseUmansCatalog({ model: { name: "x" } }), undefined);
      const parsed = parseUmansCatalog({
        "m-live": { name: "m-live", capabilities: { context_window: 1000 } },
        "m-old": { name: "m-old", deprecation: "2026-01-01", capabilities: {} },
      });
      assert.ok(parsed);
      const models = toUmansModels(parsed);
      assert.deepEqual(models.map((model) => model.id), ["m-live"]);
    },

    "registration wires Anthropic Messages, auth header, oauth, and discovery": async () => {
      const requests = [];
      const fetchImpl = async (url) => {
        requests.push(String(url));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            "m-live": {
              name: "m-live",
              display_name: "Live Model",
              capabilities: {
                context_window: 100000,
                max_completion_tokens: 8192,
                recommended_max_tokens: 8000,
                supports_vision: false,
                reasoning: { supported: true, can_disable: true, levels: ["none", "high"] },
              },
            },
          }),
        };
      };
      const { pi, providers } = fakePi();
      await registerProviderSpec(
        pi,
        createUmansSpec({ env: {}, fetch: fetchImpl }),
        {},
      );
      assert.equal(providers.length, 1);
      const [provider] = providers;
      assert.equal(provider.id, "umans");
      assert.equal(provider.config.baseUrl, UMANS_DEFAULT_BASE_URL);
      assert.equal(provider.config.api, "anthropic-messages");
      assert.equal(provider.config.authHeader, true);
      assert.equal(provider.config.apiKey, "$UMANS_API_KEY");
      assert.equal(provider.config.models.length, 8, "static fallback registered at startup");
      assert.equal(typeof provider.config.oauth.login, "function");

      const credentials = await provider.config.oauth.login({
        onPrompt: async () => "uk-test",
      });
      assert.equal(credentials.access, "uk-test");
      assert.equal(provider.config.oauth.getApiKey(credentials), "uk-test");

      const discovered = await provider.config.refreshModels(refreshContext());
      assert.deepEqual(requests, [`${UMANS_DEFAULT_BASE_URL}/v1/models/info`]);
      assert.equal(discovered.length, 1);
      assert.equal(discovered[0].id, "m-live");
      assert.equal(discovered[0].name, "Live Model");
      assert.equal(discovered[0].contextWindow, 100000);
      assert.equal(discovered[0].maxTokens, 8000);
      assert.deepEqual(discovered[0].thinkingLevelMap, {
        off: "none",
        minimal: null,
        low: null,
        medium: null,
        high: "high",
        xhigh: null,
      });
    },

    "base URL override and disable switch": async () => {
      const { pi, providers } = fakePi();
      await registerProviderSpec(
        pi,
        createUmansSpec({ env: { UMANS_BASE_URL: "https://umans.staging.example/" } }),
        {},
      );
      assert.equal(providers[0].config.baseUrl, "https://umans.staging.example");

      const disabled = fakePi();
      const registered = await registerProviderSpec(
        disabled.pi,
        createUmansSpec({ env: { UMANS_DISABLE: "1" } }),
        { UMANS_DISABLE: "1" },
      );
      assert.equal(registered, false);
      assert.equal(disabled.providers.length, 0);
    },
  },
  { name: "umans" },
);
