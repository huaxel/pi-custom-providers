// Provider doctor: read-only probes and the /provider-doctor command.
import assert from "node:assert/strict";

import {
  formatDoctorJson,
  formatDoctorReport,
  parseDoctorArgs,
  probeProvider,
} from "../lib/registry/doctor.ts";
import { registerDoctorCommand } from "../lib/registry/doctor-command.ts";
import { runTests } from "./harness.mjs";

function target(overrides = {}) {
  return {
    id: "demo",
    name: "Demo",
    auth: { configured: true, source: "environment" },
    models: [
      {
        id: "demo-chat",
        reasoning: true,
        compat: {
          maxTokensField: "max_tokens",
          supportsDeveloperRole: false,
          supportsUsageInStreaming: true,
        },
        baseUrl: "https://demo.example/v1",
      },
    ],
    resolveAuth: async () => ({ ok: true, apiKey: "demo-key" }),
    ...overrides,
  };
}

await runTests(
  {
    "missing credentials skip the endpoint probe": async () => {
      let calls = 0;
      const result = await probeProvider(
        target({
          auth: { configured: false },
          resolveAuth: async () => {
            calls += 1;
            return { ok: false, error: "should not be called" };
          },
        }),
        {
          fetch: async () => {
            calls += 1;
            return { ok: true, json: async () => ({ data: [] }) };
          },
        },
      );
      assert.equal(calls, 0);
      assert.equal(result.auth, "not configured");
      assert.equal(result.endpoint, "skipped (no auth)");
      assert.equal(result.catalog, "1 chat model");
      assert.equal(
        result.compat,
        "reasoning, maxTokens=max_tokens, no-developer-role, stream-usage",
      );
    },

    "healthy provider reports endpoint reachability and listed models": async () => {
      const requests = [];
      const result = await probeProvider(target(), {
        fetch: async (url, init) => {
          requests.push({ url: String(url), headers: init.headers });
          return { ok: true, status: 200, json: async () => ({ data: [{}, {}, {}] }) };
        },
      });
      assert.equal(requests.length, 1);
      assert.equal(requests[0].url, "https://demo.example/v1/models");
      assert.equal(requests[0].headers.authorization, "Bearer demo-key");
      assert.equal(result.auth, "ok (environment)");
      assert.match(result.endpoint, /^ok \(\d+ms, 3 listed\)$/);
    },

    "auth resolution errors are reported without probing": async () => {
      let called = false;
      const result = await probeProvider(
        target({ resolveAuth: async () => ({ ok: false, error: "key expired" }) }),
        {
          fetch: async () => {
            called = true;
            return { ok: true, json: async () => ({}) };
          },
        },
      );
      assert.equal(called, false);
      assert.equal(result.auth, "error: key expired");
      assert.equal(result.endpoint, "skipped (auth unresolved)");
    },

    "HTTP errors and network failures are distinguished": async () => {
      const rejected = await probeProvider(target(), {
        fetch: async () => ({ ok: false, status: 401, json: async () => ({}) }),
      });
      assert.match(rejected.endpoint, /^HTTP 401 \(\d+ms\)$/);

      const unreachable = await probeProvider(target(), {
        fetch: async () => {
          throw new Error("connect ECONNREFUSED");
        },
      });
      assert.equal(unreachable.endpoint, "unreachable: connect ECONNREFUSED");
    },

    "usage adapters are probed only when requested": async () => {
      const withoutUsage = await probeProvider(target({ usageAdapter: "demo" }), {
        checkUsage: false,
        usageFetchers: { demo: async () => ({ windows: [{}] }) },
      });
      assert.equal(withoutUsage.usage, undefined);

      const ok = await probeProvider(target({ usageAdapter: "demo" }), {
        checkUsage: true,
        usageFetchers: { demo: async () => ({ windows: [{ label: "5h" }] }) },
      });
      assert.equal(ok.usage, "ok (1 window)");

      const failed = await probeProvider(target({ usageAdapter: "demo" }), {
        checkUsage: true,
        usageFetchers: { demo: async () => ({ windows: [], error: "no-auth" }) },
      });
      assert.equal(failed.usage, "error: no-auth");

      const missing = await probeProvider(target({ usageAdapter: "demo" }), {
        checkUsage: true,
        usageFetchers: {},
      });
      assert.equal(missing.usage, "no adapter for demo");
    },

    "report formatting and argument parsing": async () => {
      assert.deepEqual(parseDoctorArgs("opendesign --usage"), {
        filters: ["opendesign"],
        all: false,
        checkUsage: true,
        deep: false,
        refresh: false,
        json: false,
      });
      assert.deepEqual(parseDoctorArgs("--all --deep"), {
        filters: [],
        all: true,
        checkUsage: false,
        deep: true,
        refresh: false,
        json: false,
      });
      assert.deepEqual(parseDoctorArgs("--refresh"), {
        filters: [],
        all: false,
        checkUsage: false,
        deep: false,
        refresh: true,
        json: false,
      });
      assert.deepEqual(parseDoctorArgs("demo --json"), {
        filters: ["demo"],
        all: false,
        checkUsage: false,
        deep: false,
        refresh: false,
        json: true,
      });

      const report = formatDoctorReport([
        {
          id: "a",
          name: "A",
          auth: "ok",
          catalog: "1 chat model",
          endpoint: "ok (1ms)",
          compat: "no-reasoning",
        },
        {
          id: "b",
          name: "B",
          auth: "not configured",
          catalog: "0 chat models",
          endpoint: "skipped (no auth)",
          compat: "no chat models",
          usage: "no adapter",
        },
      ]);
      const lines = report.split("\n");
      assert.equal(lines.length, 3);
      assert.ok(lines[0].includes("provider") && lines[0].includes("usage"));
      assert.ok(lines[1].startsWith("a "));
      assert.ok(lines[2].startsWith("b "));
      assert.ok(lines[2].includes("no adapter"));

      const parsed = JSON.parse(
        formatDoctorJson([
          {
            id: "a",
            name: "A",
            auth: "ok",
            catalog: "1 chat model",
            endpoint: "ok (1ms)",
            compat: "no-reasoning",
            refresh: "2 models",
          },
        ]),
      );
      assert.equal(parsed.providers.length, 1);
      assert.equal(parsed.providers[0].id, "a");
      assert.equal(parsed.providers[0].refresh, "2 models");
      assert.equal(parsed.providers[0].usage, undefined);
    },

    "deep completion probe reports the answer or the failure": async () => {
      const fetchOk = async () => ({ ok: true, status: 200, json: async () => ({ data: [{}] }) });
      const ok = await probeProvider(
        target({
          complete: async () => ({ ok: true, detail: "OK", latencyMs: 120 }),
        }),
        { deep: true, fetch: fetchOk },
      );
      assert.equal(ok.completion, "ok: OK (120ms)");

      const failed = await probeProvider(
        target({
          complete: async () => ({ ok: false, detail: "401 unauthorized" }),
        }),
        { deep: true, fetch: fetchOk },
      );
      assert.equal(failed.completion, "error: 401 unauthorized");

      const shallow = await probeProvider(target({ complete: async () => ({ ok: true, detail: "OK" }) }), {
        fetch: fetchOk,
      });
      assert.equal(shallow.completion, undefined);

      const unsupported = await probeProvider(target(), { deep: true, fetch: fetchOk });
      assert.equal(unsupported.completion, "skipped (not supported)");

      const noAuth = await probeProvider(
        target({ auth: { configured: false }, complete: async () => ({ ok: true, detail: "OK" }) }),
        { deep: true, fetch: fetchOk },
      );
      assert.equal(noAuth.completion, "skipped (no auth)");
    },

    "refresh probe reports the discovered model count or the failure": async () => {
      const fetchOk = async () => ({ ok: true, status: 200, json: async () => ({ data: [{}] }) });
      const refreshed = await probeProvider(
        target({ refresh: async () => ({ count: 12 }) }),
        { refresh: true, fetch: fetchOk },
      );
      assert.equal(refreshed.refresh, "12 models");

      const single = await probeProvider(target({ refresh: async () => ({ count: 1 }) }), {
        refresh: true,
        fetch: fetchOk,
      });
      assert.equal(single.refresh, "1 model");

      const failed = await probeProvider(
        target({
          refresh: async () => {
            throw new Error("catalog 503");
          },
        }),
        { refresh: true, fetch: fetchOk },
      );
      assert.equal(failed.refresh, "error: catalog 503");

      const unsupported = await probeProvider(target(), { refresh: true, fetch: fetchOk });
      assert.equal(unsupported.refresh, "skipped (not supported)");

      const shallow = await probeProvider(target({ refresh: async () => ({ count: 1 }) }), {
        fetch: fetchOk,
      });
      assert.equal(shallow.refresh, undefined);
    },

    "the command selects configured providers by default and filters by alias": async () => {
      const commands = new Map();
      const pi = {
        registerCommand(name, definition) {
          commands.set(name, definition);
        },
      };
      registerDoctorCommand(pi, [
        {
          id: "demo",
          name: "Demo",
          aliases: ["demo-ai"],
          credential: { kind: "env", variable: "DEMO_KEY" },
          usage: { provider: "demo" },
        },
      ]);
      assert.ok(commands.has("provider-doctor"));

      const chatModel = {
        id: "demo-chat",
        reasoning: false,
        compat: { maxTokensField: "max_tokens" },
        baseUrl: "https://demo.example/v1",
      };
      const registry = {
        getRegisteredProviderIds: () => ["demo", "other"],
        getProviderAuthStatus: (id) =>
          id === "demo" ? { configured: true, source: "environment" } : { configured: false },
        getProviderDisplayName: (id) => (id === "demo" ? "Demo" : "Other"),
        getModelsOfType: (type, id) => (id === "demo" ? [chatModel] : []),
        find: (id, modelId) => (id === "demo" && modelId === "demo-chat" ? chatModel : undefined),
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }),
        getRegisteredProviderConfig: () => ({
          refreshModels: async () => [chatModel, chatModel],
        }),
        complete: async () => ({
          stopReason: "stop",
          content: [{ type: "text", text: "OK" }],
          usage: {},
        }),
      };
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ data: [{}] }) });
      try {
        const notifications = [];
        const ctx = {
          modelRegistry: registry,
          ui: { notify: (message, type) => notifications.push({ message, type }) },
        };

        await commands.get("provider-doctor").handler("", ctx);
        assert.equal(notifications.length, 1);
        assert.ok(notifications[0].message.includes("demo"));
        assert.ok(!notifications[0].message.includes("other"), "unconfigured provider skipped");

        notifications.length = 0;
        await commands.get("provider-doctor").handler("demo-ai", ctx);
        assert.ok(notifications[0].message.includes("demo"));

        notifications.length = 0;
        await commands.get("provider-doctor").handler("--all", ctx);
        assert.ok(notifications[0].message.includes("other"), "--all includes unconfigured providers");

        notifications.length = 0;
        await commands.get("provider-doctor").handler("demo --deep", ctx);
        assert.ok(notifications[0].message.includes("completion"));
        assert.ok(notifications[0].message.includes("ok: OK"));

        notifications.length = 0;
        await commands.get("provider-doctor").handler("demo --refresh", ctx);
        assert.ok(notifications[0].message.includes("refresh"));
        assert.ok(notifications[0].message.includes("2 models"));

        notifications.length = 0;
        await commands.get("provider-doctor").handler("demo --json", ctx);
        const report = JSON.parse(notifications[0].message);
        assert.equal(report.providers[0].id, "demo");
        assert.equal(report.providers[0].catalog, "1 chat model");
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  },
  { name: "provider doctor" },
);
