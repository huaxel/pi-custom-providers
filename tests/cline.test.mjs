// Cline and ClinePass: WorkOS device-code login, token refresh, catalogs.
import assert from "node:assert/strict";

import {
  createClineOrganizationSelection,
  createClinePersonalSelection,
  loadClineAccountChoices,
  switchClineAccountChoice,
} from "../lib/cline-account.ts";
import {
  getClinePromptCacheCompat,
  normalizeClinePromptCachePayload,
} from "../lib/cline-cache.ts";
import {
  CLINE_WORKOS_CLIENT_ID,
  createClineLogin,
  createClineRefresh,
  getClineApiKey,
} from "../lib/cline-auth.ts";
import { registerProviderSpec } from "../lib/registry/register.ts";
import {
  CLINE_BASE_URL,
  CLINE_PASS_MODELS,
  CLINE_RECOMMENDED_MODELS_URL,
  createClineSpecs,
  parseClinePassModels,
  parseClineRecommendedModels,
  parseModelsDevClineModels,
} from "../providers/cline.ts";
import { runTests, tempDir } from "./harness.mjs";

function fakePi() {
  const providers = [];
  const handlers = new Map();
  const commands = new Map();
  return {
    providers,
    handlers,
    commands,
    pi: {
      registerProvider(id, config) {
        providers.push({ id, config });
      },
      registerCommand(name, definition) {
        commands.set(name, definition);
      },
      on(event, handler) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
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
    text: async () => JSON.stringify(body),
  };
}

await runTests(
  {
    "device-code login polls WorkOS, registers tokens, and reports the code": async () => {
      const requests = [];
      let authenticateCalls = 0;
      const fetchImpl = async (url, init) => {
        requests.push({ url: String(url), body: init?.body ? String(init.body) : undefined });
        if (String(url).endsWith("/authorize/device")) {
          return jsonResponse({
            device_code: "dev-1",
            user_code: "ABCD-1234",
            verification_uri: "https://workos.example/device",
            verification_uri_complete: "https://workos.example/device?code=ABCD-1234",
            expires_in: 30,
            interval: 1,
          });
        }
        if (String(url).endsWith("/user_management/authenticate")) {
          authenticateCalls += 1;
          if (authenticateCalls === 1) {
            return jsonResponse({ error: "authorization_pending" }, 400);
          }
          return jsonResponse({ access_token: "workos-at", refresh_token: "workos-rt" });
        }
        if (String(url).endsWith("/api/v1/auth/register")) {
          return jsonResponse({
            success: true,
            data: {
              accessToken: "cline-at",
              refreshToken: "cline-rt",
              expiresAt: "2030-01-01T00:00:00.000Z",
            },
          });
        }
        throw new Error(`unexpected ${url}`);
      };
      const sleeps = [];
      const login = createClineLogin({ fetch: fetchImpl, sleep: async (ms) => sleeps.push(ms) });
      const deviceCodes = [];
      const auths = [];
      const credentials = await login({
        onDeviceCode: (info) => deviceCodes.push(info),
        onAuth: (info) => auths.push(info),
      });

      assert.equal(credentials.access, "cline-at");
      assert.equal(credentials.refresh, "cline-rt");
      assert.equal(credentials.expires, Date.parse("2030-01-01T00:00:00.000Z") - 5 * 60 * 1000);
      assert.equal(deviceCodes.length, 1);
      assert.equal(deviceCodes[0].userCode, "ABCD-1234");
      assert.equal(auths[0].url, "https://workos.example/device?code=ABCD-1234");
      assert.deepEqual(sleeps, [1000], "one interval waited after authorization_pending");

      const deviceRequest = requests[0];
      assert.equal(
        deviceRequest.body,
        new URLSearchParams({ client_id: CLINE_WORKOS_CLIENT_ID }).toString(),
      );
      const authenticate = requests.find((request) => request.url.endsWith("/authenticate"));
      assert.ok(authenticate.body.includes("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code"));
      const register = requests.find((request) => request.url.endsWith("/auth/register"));
      assert.deepEqual(JSON.parse(register.body), { accessToken: "workos-at", refreshToken: "workos-rt" });
    },

    "token refresh posts the refresh token and keeps the old one as fallback": async () => {
      const requests = [];
      const refresh = createClineRefresh({
        fetch: async (url, init) => {
          requests.push({ url: String(url), body: JSON.parse(String(init.body)) });
          return jsonResponse({
            success: true,
            data: { accessToken: "new-at", expiresAt: "2030-01-01T00:00:00.000Z" },
          });
        },
      });
      const credentials = await refresh({ access: "old-at", refresh: "old-rt", expires: 0 });
      assert.deepEqual(requests, [
        {
          url: "https://api.cline.bot/api/v1/auth/refresh",
          body: { refreshToken: "old-rt", grantType: "refresh_token" },
        },
      ]);
      assert.equal(credentials.access, "new-at");
      assert.equal(credentials.refresh, "old-rt", "refresh token kept when the response omits it");
    },

    "API key carries the workos prefix once": async () => {
      assert.equal(getClineApiKey({ access: "abc", refresh: "", expires: 0 }), "workos:abc");
      assert.equal(getClineApiKey({ access: "workos:abc", refresh: "", expires: 0 }), "workos:abc");
    },

    "catalog parsers merge live entries with the bundled ClinePass list": async () => {
      const cline = parseClineRecommendedModels({
        recommended: [{ id: "anthropic/claude-sonnet-5", name: "Claude Sonnet 5" }, { id: "" }],
        free: [{ id: "z-ai/glm-5.2" }, { id: "anthropic/claude-sonnet-5" }],
      });
      assert.deepEqual(
        cline.map((model) => model.id),
        ["anthropic/claude-sonnet-5", "z-ai/glm-5.2"],
        "duplicates and empty ids dropped",
      );
      assert.equal(cline[0].name, "Claude Sonnet 5");
      assert.equal(cline[0].contextWindow, 128_000);

      const pass = parseClinePassModels({
        clinePass: [{ id: "cline-pass/glm-5.2", name: "GLM 5.2 Live" }, { id: "cline-pass/new-model" }],
      });
      assert.equal(pass.length, 2);
      assert.equal(pass[0].name, "GLM 5.2 Live");
      assert.equal(pass[0].reasoning, true, "bundled metadata kept for known ids");
      assert.equal(pass[0].maxTokens, 131_072);
      assert.equal(pass[1].contextWindow, 128_000, "unknown ids get defaults");

      assert.equal(parseClinePassModels({ clinePass: [] }).length, CLINE_PASS_MODELS.length);
      assert.equal(parseClinePassModels(undefined), CLINE_PASS_MODELS);
    },

    "prompt-cache compat applies to Claude and priced Qwen models": async () => {
      const compat = { cacheControlFormat: "anthropic", supportsLongCacheRetention: false };
      assert.deepEqual(getClinePromptCacheCompat("anthropic/claude-sonnet-5", { cacheRead: 0, cacheWrite: 0 }), compat);
      assert.deepEqual(getClinePromptCacheCompat("cline-pass/qwen3.7-plus", { cacheRead: 0.064, cacheWrite: 0.4 }), compat);
      assert.equal(getClinePromptCacheCompat("cline-pass/qwen3.7-plus", { cacheRead: 0, cacheWrite: 0 }), undefined);
      assert.equal(getClinePromptCacheCompat("deepseek/v4", { cacheRead: 0.1, cacheWrite: 0 }), undefined);

      const untouched = { messages: [{ role: "user", content: "hi" }] };
      assert.equal(normalizeClinePromptCachePayload(untouched), untouched, "payload without markers is returned as-is");

      const normalized = normalizeClinePromptCachePayload({
        cache_control: { type: "ephemeral" },
        tools: [{ name: "read", cache_control: { type: "ephemeral" } }],
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] },
          { role: "assistant", content: "ok" },
        ],
      });
      assert.deepEqual(normalized.cache_control, { type: "ephemeral" });
      assert.deepEqual(normalized.tools, [{ name: "read" }]);
      assert.deepEqual(normalized.messages[1].content, [{ type: "text", text: "hi" }]);
      assert.deepEqual(normalized.messages[1].cache_control, { type: "ephemeral" });
      assert.equal(normalized.messages[2].cache_control, undefined, "only the marked message keeps a breakpoint");
    },

    "models.dev enrichment keeps active tools, maps metadata, and prefers canonical ids": async () => {
      const models = parseModelsDevClineModels({
        openrouter: {
          models: {
            "old/model": { tool_call: true, release_date: "2024-01-01" },
            "anthropic/claude-sonnet-5": {
              name: "Claude Sonnet 5",
              tool_call: true,
              reasoning: true,
              release_date: "2026-01-01",
              limit: { context: 200000, input: 150000, output: 32000 },
              cost: { input: 3, output: 15, cache_read: 0.3 },
              modalities: { input: ["text", "image"] },
            },
            "z-ai/glm-5": { tool_call: true, release_date: "2026-02-01" },
            "zai/glm-5": { tool_call: true, release_date: "2026-02-01" },
            "no-tools/model": { tool_call: false, release_date: "2026-03-01" },
            "deprecated/model": { tool_call: true, status: "deprecated", release_date: "2026-03-01" },
          },
        },
        vercel: {
          models: {
            "zai/glm-5": { tool_call: true, release_date: "2026-02-01" },
            "other/model": { tool_call: true, release_date: "2026-03-01" },
          },
        },
      });
      assert.deepEqual(models.map((model) => model.id), [
        "zai/glm-5",
        "anthropic/claude-sonnet-5",
        "old/model",
      ]);
      const claude = models.find((model) => model.id === "anthropic/claude-sonnet-5");
      assert.equal(claude.reasoning, true);
      assert.equal(claude.contextWindow, 200000);
      assert.equal(claude.maxTokens, 32000);
      assert.deepEqual(claude.cost, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 });
      assert.deepEqual(claude.input, ["text", "image"]);
      assert.deepEqual(claude.compat, {
        cacheControlFormat: "anthropic",
        supportsLongCacheRetention: false,
      });
    },

    "account choices list personal and organizations with balances": async () => {
      const requests = [];
      const fetchImpl = async (url, init) => {
        requests.push({ url: String(url), method: init?.method ?? "GET", body: init?.body ? String(init.body) : undefined });
        if (String(url).endsWith("/users/me")) {
          return jsonResponse({
            success: true,
            data: {
              id: "user-1",
              organizations: [
                { organizationId: "org-1", name: "Acme", roles: ["admin"], active: true },
                { organizationId: "org-2", name: "Beta" },
              ],
            },
          });
        }
        if (String(url).includes("/users/user-1/balance")) {
          return jsonResponse({ success: true, data: { balance: 1_234_500 } });
        }
        if (String(url).includes("/organizations/org-1/balance")) {
          return jsonResponse({ success: true, data: { balance: 5_000_000 } });
        }
        if (String(url).includes("/organizations/org-2/balance")) {
          return jsonResponse({ error: "nope" }, 500);
        }
        if (String(url).endsWith("/users/active-account")) {
          return jsonResponse({ success: true });
        }
        throw new Error(`unexpected ${url}`);
      };

      const choices = await loadClineAccountChoices("workos:t", { fetch: fetchImpl });
      assert.deepEqual(choices.map((choice) => choice.label), [
        "  Personal account — $1.23",
        "✓ Acme (admin) — $5.00 — org-1",
        "  Beta — org-2",
      ]);
      assert.equal(choices[0].organization, null);
      assert.equal(choices[1].organization.organizationId, "org-1");

      const orgName = await switchClineAccountChoice("workos:t", choices[1], { fetch: fetchImpl });
      assert.equal(orgName, "Acme");
      const personalName = await switchClineAccountChoice("workos:t", choices[0], { fetch: fetchImpl });
      assert.equal(personalName, "Personal account");
      const switches = requests.filter((request) => request.url.endsWith("/users/active-account"));
      assert.equal(switches.length, 2);
      assert.equal(switches[0].method, "PUT");
      assert.deepEqual(JSON.parse(switches[0].body), { organizationId: "org-1" });
      assert.deepEqual(JSON.parse(switches[1].body), { organizationId: null });
    },

    "post-login account selection picks an organization or forces personal": async () => {
      const fetchImpl = async (url, init) => {
        if (String(url).endsWith("/users/me")) {
          return jsonResponse({
            success: true,
            data: { id: "user-1", organizations: [{ organizationId: "org-1", name: "Acme", active: true }] },
          });
        }
        if (String(url).includes("/balance")) return jsonResponse({ success: true, data: {} });
        if (String(url).endsWith("/users/active-account")) {
          return jsonResponse({ success: true });
        }
        throw new Error(`unexpected ${url}`);
      };
      const credentials = { access: "at", refresh: "rt", expires: 0 };
      const progress = [];
      const selections = [];
      await createClineOrganizationSelection({ fetch: fetchImpl })(credentials, {
        onProgress: (message) => progress.push(message),
        onSelect: async (prompt) => {
          selections.push(prompt);
          return "org-1";
        },
      });
      assert.equal(selections.length, 1);
      assert.ok(selections[0].options.some((option) => option.id === "org-1"));
      assert.ok(progress.some((message) => message.includes("Acme")));

      const personalProgress = [];
      await createClinePersonalSelection({ fetch: fetchImpl })(credentials, {
        onProgress: (message) => personalProgress.push(message),
      });
      assert.ok(personalProgress.some((message) => message.includes("Personal account")));
    },

    "the /cline-org command switches the active account through the UI": async () => {
      const requests = [];
      const fetchImpl = async (url, init) => {
        requests.push({ url: String(url), body: init?.body ? String(init.body) : undefined });
        if (String(url).endsWith("/users/me")) {
          return jsonResponse({
            success: true,
            data: { id: "user-1", organizations: [{ organizationId: "org-1", name: "Acme" }] },
          });
        }
        if (String(url).includes("/balance")) return jsonResponse({ success: true, data: {} });
        if (String(url).endsWith("/users/active-account")) return jsonResponse({ success: true });
        throw new Error(`unexpected ${url}`);
      };
      const { pi, commands } = fakePi();
      for (const spec of createClineSpecs({ fetch: fetchImpl, env: {} })) {
        await registerProviderSpec(pi, spec, {});
      }
      assert.ok(commands.has("cline-org"));
      const notifications = [];
      await commands.get("cline-org").handler("", {
        hasUI: true,
        modelRegistry: { getApiKeyForProvider: async () => "workos:t" },
        ui: {
          select: async (_title, labels) => labels.find((label) => label.includes("Acme")),
          notify: (message, type) => notifications.push({ message, type }),
        },
      });
      assert.deepEqual(notifications, [{ message: "Cline active account: Acme", type: "info" }]);
      const switchRequest = requests.find((request) => request.url.endsWith("/users/active-account"));
      assert.deepEqual(JSON.parse(switchRequest.body), { organizationId: "org-1" });
    },

    "both providers register with OAuth, headers, and discovery": async () => {
      const { dir, cleanup } = tempDir("cline-models-dev-");
      try {
        const requests = [];
        const fetchImpl = async (url) => {
          requests.push(String(url));
          if (String(url).includes("models.dev")) {
            return jsonResponse({
              openrouter: {
                models: {
                  "z-ai/glm-5": {
                    name: "GLM-5",
                    tool_call: true,
                    release_date: "2026-02-01",
                    limit: { context: 100000, output: 16000 },
                  },
                  "old/deprecated": { tool_call: true, status: "deprecated" },
                },
              },
            });
          }
          return jsonResponse({
            recommended: [{ id: "anthropic/claude-sonnet-5", name: "Claude Sonnet 5" }],
            free: [{ id: "z-ai/glm-5.2" }],
            clinePass: [{ id: "cline-pass/glm-5.2", name: "GLM 5.2" }],
          });
        };
        const { pi, providers, handlers } = fakePi();
        for (const spec of createClineSpecs({
          fetch: fetchImpl,
          env: {},
          modelsDevCachePath: `${dir}/models-dev.json`,
        })) {
          await registerProviderSpec(pi, spec, {});
        }
        assert.deepEqual(
          providers.map((provider) => provider.id),
          ["cline", "cline-pass"],
        );
        for (const provider of providers) {
          assert.equal(provider.config.baseUrl, CLINE_BASE_URL);
          assert.equal(provider.config.apiKey, "$CLINE_API_KEY");
          assert.equal(provider.config.authHeader, true);
          assert.equal(provider.config.headers["X-CLIENT-TYPE"], "pi");
          assert.equal(typeof provider.config.oauth.login, "function");
          assert.equal(typeof provider.config.oauth.refreshToken, "function");
          assert.equal(provider.config.oauth.getApiKey({ access: "a", refresh: "r", expires: 0 }), "workos:a");
        }
        assert.equal(providers[1].config.models.length, CLINE_PASS_MODELS.length, "bundled fallback registered");
        assert.equal(providers[1].config.models[0].type, "chat");

        const clineModels = await providers[0].config.refreshModels(refreshContext());
        assert.deepEqual(clineModels.map((model) => model.id), [
          "anthropic/claude-sonnet-5",
          "z-ai/glm-5.2",
          "z-ai/glm-5",
        ]);
        assert.deepEqual(clineModels[0].compat, {
          cacheControlFormat: "anthropic",
          supportsLongCacheRetention: false,
        });
        assert.equal(clineModels[1].compat, undefined);
        assert.equal(clineModels[2].contextWindow, 100000, "models.dev metadata enriches the catalog");

        const passModels = await providers[1].config.refreshModels(refreshContext());
        assert.deepEqual(passModels.map((model) => model.id), ["cline-pass/glm-5.2"]);
        assert.equal(requests.length, 3, "recommended + models.dev for cline, recommended for cline-pass");
        assert.ok(requests.some((url) => url.includes("models.dev")));

        // Second refresh reads the models.dev cache instead of fetching again.
        await providers[0].config.refreshModels(refreshContext());
        assert.equal(requests.filter((url) => url.includes("models.dev")).length, 1);

        const handler = handlers.get("before_provider_request")?.[0];
        assert.equal(typeof handler, "function");
        const payload = {
          messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }],
        };
        const other = handler({ payload }, { model: { provider: "other" } });
        assert.equal(other, undefined, "other providers are untouched");
        const result = handler({ payload }, { model: { provider: "cline" } });
        assert.deepEqual(result.cache_control, { type: "ephemeral" });
        assert.deepEqual(result.messages[0].cache_control, { type: "ephemeral" });
      } finally {
        cleanup();
      }
    },
  },
  { name: "cline" },
);
