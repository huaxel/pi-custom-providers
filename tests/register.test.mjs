// Registry runtime edge cases: credential kinds, compat merging, hooks,
// commands, and usage command error handling.
import assert from "node:assert/strict";

import { registerProviderSpec } from "../lib/registry/register.ts";
import { defineProvider } from "../lib/registry/spec.ts";
import { runTests } from "./harness.mjs";

function fakePi() {
  const providers = [];
  const commands = new Map();
  const handlers = new Map();
  return {
    providers,
    commands,
    handlers,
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

const MODEL = {
  type: "chat",
  id: "m1",
  name: "M1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000,
  maxTokens: 100,
};

await runTests(
  {
    "missing config credential skips the provider but still registers commands": async () => {
      const { pi, providers, commands } = fakePi();
      const registered = await registerProviderSpec(
        pi,
        defineProvider({
          id: "configless",
          name: "Configless",
          baseUrl: "https://example/v1",
          credential: { kind: "config", resolve: () => undefined },
          models: [MODEL],
          commands: [{ name: "configless-setup", description: "Set up", handler: () => {} }],
        }),
        {},
      );
      assert.equal(registered, false);
      assert.equal(providers.length, 0);
      assert.ok(commands.has("configless-setup"));
    },

    "dynamic credentials are escaped and supply name and base URL": async () => {
      const { pi, providers } = fakePi();
      await registerProviderSpec(
        pi,
        defineProvider({
          id: "dynamic",
          name: (credential) => credential?.name ?? "Dynamic",
          credential: {
            kind: "dynamic",
            resolve: async () => ({
              apiKey: "!literal$key",
              baseUrl: "https://dyn.example/v1",
              name: "Dynamic Plus",
            }),
          },
          models: [MODEL],
        }),
        {},
      );
      assert.equal(providers.length, 1);
      assert.equal(providers[0].config.apiKey, "$!literal$$key");
      assert.equal(providers[0].config.name, "Dynamic Plus");
      assert.equal(providers[0].config.baseUrl, "https://dyn.example/v1");
    },

    "spec compat merges under per-model compat and onto refreshed models": async () => {
      const { pi, providers } = fakePi();
      await registerProviderSpec(
        pi,
        defineProvider({
          id: "compat",
          name: "Compat",
          baseUrl: "https://compat.example/v1",
          credential: { kind: "env", variable: "COMPAT_KEY" },
          compat: { supportsDeveloperRole: false, maxTokensField: "max_tokens" },
          models: [
            {
              ...MODEL,
              compat: { supportsDeveloperRole: true, supportsStore: false },
            },
          ],
          refreshModels: async () => [{ ...MODEL, id: "m2", name: "M2" }],
        }),
        {},
      );
      assert.deepEqual(providers[0].config.models[0].compat, {
        supportsDeveloperRole: true,
        maxTokensField: "max_tokens",
        supportsStore: false,
      });
      const refreshed = await providers[0].config.refreshModels({
        allowNetwork: true,
        signal: new AbortController().signal,
        publish: async () => true,
      });
      assert.equal(refreshed[0].id, "m2");
      assert.deepEqual(refreshed[0].compat, {
        supportsDeveloperRole: false,
        maxTokensField: "max_tokens",
      });
    },

    "enabled false skips registration, commands, and hooks": async () => {
      const { pi, providers, commands, handlers } = fakePi();
      const registered = await registerProviderSpec(
        pi,
        defineProvider({
          id: "disabled",
          name: "Disabled",
          baseUrl: "https://disabled.example/v1",
          credential: { kind: "env", variable: "DISABLED_KEY" },
          enabled: () => false,
          models: [MODEL],
          commands: [{ name: "disabled-cmd", description: "x", handler: () => {} }],
          hooks: { sessionStart: () => {} },
        }),
        {},
      );
      assert.equal(registered, false);
      assert.equal(providers.length, 0);
      assert.equal(commands.size, 0);
      assert.equal(handlers.size, 0);
    },

    "hooks receive the runtime and beforeProviderRequest returns its result": async () => {
      const { pi, providers, handlers } = fakePi();
      const seen = [];
      await registerProviderSpec(
        pi,
        defineProvider({
          id: "hooked",
          name: "Hooked",
          baseUrl: "https://hooked.example/v1",
          credential: { kind: "env", variable: "HOOKED_KEY" },
          models: [MODEL],
          hooks: {
            sessionStart: (ctx, runtime) => {
              seen.push({ hook: "sessionStart", spec: runtime.spec.id, ctx });
            },
            afterProviderResponse: (event, ctx, runtime) => {
              seen.push({ hook: "after", status: event.status, spec: runtime.spec.id });
            },
            beforeProviderRequest: (event, ctx, runtime) => {
              seen.push({ hook: "before", payload: event.payload, spec: runtime.spec.id });
              return { rewritten: true };
            },
          },
        }),
        {},
      );
      assert.equal(providers.length, 1);
      await handlers.get("session_start")[0]({}, { ui: { notify: () => {} } });
      await handlers.get("after_provider_response")[0]({ status: 200, headers: {} }, {});
      const rewritten = handlers.get("before_provider_request")[0]({ payload: { a: 1 } }, {});
      assert.deepEqual(rewritten, { rewritten: true });
      assert.deepEqual(
        seen.map((entry) => entry.hook),
        ["sessionStart", "after", "before"],
      );
      assert.ok(seen.every((entry) => entry.spec === "hooked"));
    },

    "usage command reports info, warning on snapshot error, and error on throw": async () => {
      const runUsage = async (fetch) => {
        const { pi, commands } = fakePi();
        await registerProviderSpec(
          pi,
          defineProvider({
            id: "usaged",
            name: "Usaged",
            baseUrl: "https://usaged.example/v1",
            credential: { kind: "env", variable: "USAGED_KEY" },
            models: [MODEL],
            usage: {
              provider: "usaged-registry-test",
              fetch,
              command: {
                name: "usaged-usage",
                description: "Show usaged usage",
                format: (snapshot) => `snapshot:${snapshot.error ?? snapshot.windows?.length ?? "none"}`,
              },
            },
          }),
          {},
        );
        const notifications = [];
        await commands.get("usaged-usage").handler("", {
          ui: { notify: (message, type) => notifications.push({ message, type }) },
        });
        return notifications[0];
      };

      assert.deepEqual(await runUsage(async () => ({ windows: [1, 2] })), {
        message: "snapshot:2",
        type: "info",
      });
      assert.deepEqual(await runUsage(async () => ({ windows: [], error: "no-auth" })), {
        message: "snapshot:no-auth",
        type: "warning",
      });
      assert.deepEqual(await runUsage(async () => { throw new Error("boom"); }), {
        message: "usaged-registry-test usage failed: boom",
        type: "error",
      });
    },

    "usage command without an adapter warns instead of failing": async () => {
      const { pi, commands } = fakePi();
      await registerProviderSpec(
        pi,
        defineProvider({
          id: "noadapter",
          name: "No Adapter",
          baseUrl: "https://noadapter.example/v1",
          credential: { kind: "env", variable: "NOADAPTER_KEY" },
          models: [MODEL],
          usage: {
            provider: "definitely-not-a-provider",
            command: { name: "noadapter-usage", description: "x", format: () => "unused" },
          },
        }),
        {},
      );
      const notifications = [];
      await commands.get("noadapter-usage").handler("", {
        ui: { notify: (message, type) => notifications.push({ message, type }) },
      });
      assert.deepEqual(notifications, [
        {
          message: "definitely-not-a-provider usage is not available in this install.",
          type: "warning",
        },
      ]);
    },
  },
  { name: "registry runtime" },
);
