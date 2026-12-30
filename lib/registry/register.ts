/**
 * Turns ProviderSpecs into Pi registrations.
 *
 * Registration is uniform: resolve the credential, build the provider config,
 * wire hooks/commands, and make the usage adapter visible in the fetcher
 * registry the footer reads. Provider files contain no registration code.
 *
 * Commands register even when the credential is missing, so a provider whose
 * sign-in happens later (dl) can be activated by its own command. Hooks install
 * with the first provider registration and only once.
 */
import type {
  ExtensionAPI,
  ProviderConfig,
  ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import {
  PROVIDER_FETCHERS,
  PROVIDER_MAP,
  type ProviderFetcher,
} from "@juanbenjumea/pi-provider-usage-fetcher";

import {
  escapeLiteralApiKey,
  isUsageError,
  type ChatModelSpec,
  type DynamicCredential,
  type ProviderRuntime,
  type ProviderSpec,
} from "./spec.ts";

function resolveBaseUrl(
  spec: ProviderSpec,
  env: NodeJS.ProcessEnv,
  credential: DynamicCredential | undefined,
): string | undefined {
  if (typeof spec.baseUrl === "function") return spec.baseUrl(env, credential);
  return credential?.baseUrl ?? spec.baseUrl;
}

function resolveName(spec: ProviderSpec, credential: DynamicCredential | undefined): string {
  return typeof spec.name === "function" ? spec.name(credential) : spec.name;
}

/** Register one provider spec. Returns false when no provider was registered. */
export async function registerProviderSpec(
  pi: ExtensionAPI,
  spec: ProviderSpec,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (spec.enabled && !spec.enabled(env)) return false;

  let apiKey: string | undefined;
  let credential: DynamicCredential | undefined;
  let missing = false;
  switch (spec.credential.kind) {
    case "stored":
      break;
    case "env":
      apiKey = `$${spec.credential.variable}`;
      break;
    case "config": {
      const value = spec.credential.resolve(env);
      if (!value) missing = true;
      else apiKey = value;
      break;
    }
    case "dynamic": {
      credential = await spec.credential.resolve(env);
      if (!credential) missing = true;
      else apiKey = escapeLiteralApiKey(credential.apiKey);
      break;
    }
  }

  const baseUrl = resolveBaseUrl(spec, env, credential);
  const name = resolveName(spec, credential);

  const model = (definition: ChatModelSpec): ChatModelSpec =>
    spec.compat ? { ...definition, compat: { ...spec.compat, ...definition.compat } } : definition;

  let hooksInstalled = false;
  let registered = false;

  const runtime: ProviderRuntime = {
    env,
    pi,
    spec,
    credential,
    model,
    buildConfig(overrides = {}) {
      const activeCredential = overrides.credential ?? credential;
      const resolvedName = overrides.name ?? resolveName(spec, activeCredential);
      const resolvedBaseUrl = overrides.baseUrl ?? resolveBaseUrl(spec, env, activeCredential);
      const resolvedApiKey = overrides.credential
        ? escapeLiteralApiKey(overrides.credential.apiKey)
        : apiKey;
      const models = overrides.models ?? spec.models;
      return {
        name: resolvedName,
        ...(resolvedBaseUrl !== undefined ? { baseUrl: resolvedBaseUrl } : {}),
        ...(resolvedApiKey !== undefined ? { apiKey: resolvedApiKey } : {}),
        ...(spec.api ? { api: spec.api } : {}),
        ...(spec.headers ? { headers: spec.headers } : {}),
        ...(spec.authHeader !== undefined ? { authHeader: spec.authHeader } : {}),
        ...(models ? { models: models.map(model) } : {}),
        ...(spec.oauth ? { oauth: spec.oauth } : {}),
        ...(spec.streamSimple ? { streamSimple: spec.streamSimple } : {}),
        ...(spec.refreshModels
          ? {
              refreshModels: async (context) =>
                (await spec.refreshModels!(context, runtime)).map(
                  (definition) => model(definition) as ProviderModelConfig,
                ),
            }
          : {}),
      };
    },
    register(config) {
      pi.registerProvider(spec.id, config ?? runtime.buildConfig());
      registered = true;
      installHooks();
    },
  };

  const installHooks = (): void => {
    if (hooksInstalled) return;
    hooksInstalled = true;
    if (spec.hooks?.sessionStart) {
      const hook = spec.hooks.sessionStart;
      pi.on("session_start", async (_event, ctx) => {
        await hook(ctx, runtime);
      });
    }
    if (spec.hooks?.afterProviderResponse) {
      const hook = spec.hooks.afterProviderResponse;
      pi.on("after_provider_response", async (event, ctx) => {
        await hook(event, ctx, runtime);
      });
    }
    if (spec.hooks?.beforeProviderRequest) {
      const hook = spec.hooks.beforeProviderRequest;
      pi.on("before_provider_request", (event, ctx) => hook(event, ctx, runtime) as never);
    }
    if (spec.hooks?.agentBeforeSettle) {
      const hook = spec.hooks.agentBeforeSettle;
      pi.on("agent_before_settle", (event, ctx) => hook(event, ctx, runtime) as never);
    }
  };

  for (const command of spec.commands ?? []) {
    pi.registerCommand(command.name, {
      description: command.description,
      handler: async (args, ctx) => {
        await command.handler(args, ctx, runtime);
      },
    });
  }

  if (spec.usage) {
    const usage = spec.usage;
    PROVIDER_MAP[usage.provider] = usage.provider;
    for (const alias of usage.aliases ?? []) PROVIDER_MAP[alias] = usage.provider;
    if (usage.fetch && !PROVIDER_FETCHERS[usage.provider]) {
      PROVIDER_FETCHERS[usage.provider] = usage.fetch as ProviderFetcher;
    }
    if (usage.onResponseHeaders) {
      const observe = usage.onResponseHeaders;
      pi.on("after_provider_response", (event) => {
        observe(event.headers, Date.now());
      });
    }
    if (usage.command) {
      const command = usage.command;
      pi.registerCommand(command.name, {
        description: command.description,
        handler: async (_args, ctx) => {
          const fetchSnapshot = (usage.fetch ?? PROVIDER_FETCHERS[usage.provider]) as
            | ((options?: unknown) => Promise<unknown>)
            | undefined;
          if (!fetchSnapshot) {
            ctx.ui.notify(`${usage.provider} usage is not available in this install.`, "warning");
            return;
          }
          try {
            const snapshot = await fetchSnapshot();
            const failed = command.isError ? command.isError(snapshot) : isUsageError(snapshot);
            ctx.ui.notify(command.format(snapshot), failed ? "warning" : "info");
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.ui.notify(`${usage.provider} usage failed: ${message}`, "error");
          }
        },
      });
    }
  }

  if (missing) return false;

  if (spec.hooks?.init) await spec.hooks.init(runtime);
  if (!registered) runtime.register();
  return true;
}

/** Register every spec in order; returns the ids that registered. */
export async function registerProviderSpecs(
  pi: ExtensionAPI,
  specs: readonly ProviderSpec[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  const registered: string[] = [];
  for (const spec of specs) {
    if (await registerProviderSpec(pi, spec, env)) registered.push(spec.id);
  }
  return registered;
}
