// Registry tests: ProviderSpecs register providers uniformly, and usage
// adapters live in the shared fetcher registry the footer reads.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  PROVIDER_FETCHERS,
  PROVIDER_MAP,
  detectProvider,
  fetchProviderUsage,
} from "@juanbenjumea/pi-provider-usage-fetcher";

import { registerProviderSpec, registerProviderSpecs } from "../lib/registry/register.ts";
import { defineProvider } from "../lib/registry/spec.ts";
import { providerSpecs } from "../providers/index.ts";
import { runTests, tempDir } from "./harness.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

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

await runTests(
  {
    "the catalog lists one spec per built-in provider": async () => {
      const specs = providerSpecs();
      const litellm = specs.find((spec) => spec.id === "litellm");
      assert.equal(litellm?.usage?.provider, "litellm");
      const ids = specs.map((spec) => spec.id).sort();
      assert.deepEqual(ids, [
        "cheaper-inference",
        "cline",
        "cline-pass",
        "cliproxyapi",
        "command-code",
        "dl",
        "fireworks",
        "freeai",
        "litellm",
        "openai-compatible",
        "opendesign",
        "openference",
        "routerplus",
        "synthetic",
        "tarka",
        "umans",
      ]);
    },

    "a spec registers provider, usage command, and header hook from one object": async () => {
      const { pi, providers, commands, handlers } = fakePi();
      const snapshot = {
        provider: "demo",
        windows: [{ label: "5h", usedPercent: 42 }],
        fetchedAt: 1,
      };
      let fetched = 0;
      let observed = 0;
      const spec = defineProvider({
        id: "demo",
        name: "Demo",
        baseUrl: "https://demo.example/v1",
        api: "openai-completions",
        credential: { kind: "env", variable: "DEMO_API_KEY" },
        compat: { supportsDeveloperRole: false, maxTokensField: "max_tokens" },
        models: [
          {
            type: "chat",
            id: "demo-chat",
            name: "Demo Chat",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 8_192,
          },
        ],
        usage: {
          provider: "demo-registry-test",
          aliases: ["demo-alias"],
          fetch: async () => {
            fetched += 1;
            return snapshot;
          },
          command: {
            name: "demo-usage",
            description: "Show demo usage",
            format: (value) => `Demo ${value.windows[0].usedPercent}%`,
          },
          onResponseHeaders: () => {
            observed += 1;
          },
        },
      });

      assert.equal(await registerProviderSpec(pi, spec), true);
      assert.equal(providers.length, 1);
      assert.equal(providers[0].id, "demo");
      assert.equal(providers[0].config.apiKey, "$DEMO_API_KEY");
      assert.equal(providers[0].config.models[0].compat.maxTokensField, "max_tokens");
      assert.equal(providers[0].config.models[0].compat.supportsDeveloperRole, false);

      const notifications = [];
      await commands.get("demo-usage").handler("", {
        ui: { notify: (message, type) => notifications.push({ message, type }) },
      });
      assert.equal(fetched, 1);
      assert.deepEqual(notifications, [{ message: "Demo 42%", type: "info" }]);

      for (const handler of handlers.get("after_provider_response") ?? []) {
        await handler({ status: 200, headers: {} }, {});
      }
      assert.equal(observed, 1, "response header hook is wired from the spec");
    },

    "the footer's fetcher registry already carries the built-in adapters": async () => {
      // This is the registry pi-dynamic-footer reads (PROVIDER_FETCHERS).
      for (const provider of ["fireworks", "opendesign", "routerplus", "dl"]) {
        assert.equal(typeof PROVIDER_FETCHERS[provider], "function", `${provider} adapter present`);
      }
      assert.equal(detectProvider("router-plus"), "routerplus");
      assert.equal(detectProvider("open-design"), "opendesign");
      assert.equal(PROVIDER_MAP["directionallylocal"], "dl");

      const snapshot = await fetchProviderUsage("router-plus", {
        apiKey: "",
        fetchImpl: async () => {
          throw new Error("offline");
        },
      });
      assert.equal(snapshot?.provider, "routerplus");
    },

    "a spec whose adapter is missing contributes it to the fetcher registry": async () => {
      const { pi } = fakePi();
      const spec = defineProvider({
        id: "registry-only",
        name: "Registry Only",
        baseUrl: "https://registry-only.example/v1",
        api: "openai-completions",
        credential: { kind: "env", variable: "REGISTRY_ONLY_KEY" },
        usage: {
          provider: "registry-only-provider",
          aliases: ["registry-only-alias"],
          fetch: async () => ({ provider: "registry-only", windows: [], fetchedAt: 1 }),
        },
      });
      await registerProviderSpec(pi, spec);
      assert.equal(detectProvider("registry-only-alias"), "registry-only-provider");
      const snapshot = await fetchProviderUsage("registry-only-alias");
      assert.equal(snapshot?.provider, "registry-only");
    },

    "duplicated usage implementations and footer patching are gone": async () => {
      for (const removed of [
        "lib/routerplus-usage.ts",
        "lib/opendesign-usage.ts",
        "lib/usage-common.ts",
      ]) {
        assert.equal(existsSync(join(root, removed)), false, `${removed} removed`);
      }
    },

    "registering the whole catalog skips providers without credentials": async () => {
      const { dir, cleanup } = tempDir("provider-registry-home-");
      const saved = {
        HOME: process.env.HOME,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
        PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
        OPENDESIGN_DISABLE: process.env.OPENDESIGN_DISABLE,
        OPENDESIGN_MODEL: process.env.OPENDESIGN_MODEL,
        OPENDESIGN_VISION_MODELS: process.env.OPENDESIGN_VISION_MODELS,
        OPENDESIGN_API_KEY: process.env.OPENDESIGN_API_KEY,
      };
      process.env.HOME = dir;
      process.env.XDG_CONFIG_HOME = dir;
      process.env.PI_CODING_AGENT_DIR = dir;
      delete process.env.OPENDESIGN_DISABLE;
      delete process.env.OPENDESIGN_MODEL;
      delete process.env.OPENDESIGN_VISION_MODELS;
      delete process.env.OPENDESIGN_API_KEY;
      try {
        const { pi, providers } = fakePi();
        const registered = await registerProviderSpecs(pi, providerSpecs(), {
          HOME: dir,
          XDG_CONFIG_HOME: dir,
          PI_CODING_AGENT_DIR: dir,
        });
        // tarka uses a stored credential; routerplus/opendesign/openference/
        // synthetic use env configs; command-code registers so /login works.
        // fireworks (no Nexus), dl (no key), and the env-gated relays skip.
        assert.deepEqual(registered.sort(), [
          "cline",
          "cline-pass",
          "command-code",
          "opendesign",
          "openference",
          "routerplus",
          "synthetic",
          "tarka",
          "umans",
        ]);
        assert.deepEqual(
          providers.map((provider) => provider.id).sort(),
          [
            "cline",
            "cline-pass",
            "command-code",
            "opendesign",
            "openference",
            "routerplus",
            "synthetic",
            "tarka",
            "umans",
          ],
        );
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        cleanup();
      }
    },
  },
  { name: "provider registry" },
);
