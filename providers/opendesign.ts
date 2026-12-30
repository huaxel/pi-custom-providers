/**
 * OpenDesign Router provider spec: cached/generated catalog at startup, live
 * discovery through Pi's refresh hook, API-key `/login`, and the usage command
 * backed by the shared usage fetcher.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import {
  fetchOpenDesignUsage,
  type FetchOpenDesignUsageOptions,
  type QuotaSnapshot,
} from "@juanbenjumea/pi-provider-usage-fetcher";

import { registerProviderSpec } from "../lib/registry/register.ts";
import { defineProvider, type ProviderRuntime, type ProviderSpec } from "../lib/registry/spec.ts";
import { createKeyLogin, getApiKey, refreshKey } from "../lib/opendesign/auth.ts";
import {
  catalogCachePath,
  fetchLiveCatalog,
  loadCachedCatalog,
  loadCatalog,
  mergeCatalog,
  resolveApiKey,
  resolveBaseUrl,
  resolveCatalogTimeoutMs,
  applyVisionOverride,
  parseVisionOverrides,
  selectModels,
  unknownVisionIds,
  writeCachedCatalog,
} from "../lib/opendesign/catalog.ts";
import {
  OPENDESIGN_API_KEY_ENV,
  OPENDESIGN_MODEL_ENV,
  OPENDESIGN_VISION_MODELS_ENV,
  OPENDESIGN_PROVIDER,
  ROUTER_MODELS,
  type RouterChatModel,
} from "../lib/opendesign/models.ts";

type CatalogSource = "live" | "cache" | "fallback";

export interface OpenDesignUsageDeps {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  agentDir?: string;
  timeoutMs?: number;
}

/** One-line summary for the /opendesign-usage command. */
export function formatOpenDesignUsage(snapshot: QuotaSnapshot | null): string {
  if (!snapshot) {
    return "OpenDesign usage unavailable: no dashboard cookie (set quota-sessions.json opendesign.cookie or OPENDESIGN_SESSION_COOKIE).";
  }
  if (snapshot.error) return `OpenDesign usage unavailable: ${snapshot.error}`;
  const lines = ["OpenDesign"];
  for (const window of snapshot.windows) {
    const reset = window.resetsIn ? ` (resets ${window.resetsIn})` : "";
    lines.push(`${window.label}: ${Math.round(window.usedPercent)}% used${reset}`);
  }
  return lines.join("\n");
}

function credentialApiKey(credential: RefreshModelsContext["credential"]): string | undefined {
  if (!credential) return undefined;
  if (credential.type === "api_key") return credential.key?.trim() || undefined;
  return credential.access?.trim() || undefined;
}

export function createOpenDesignSpec(deps: OpenDesignUsageDeps = {}): ProviderSpec {
  const baseUrl = resolveBaseUrl();
  const requested = process.env[OPENDESIGN_MODEL_ENV];
  const visionIds = parseVisionOverrides(process.env[OPENDESIGN_VISION_MODELS_ENV]);

  // The list currently offered by the provider. A background refresh updates
  // it without re-registering; /opendesign-refresh re-registers explicitly.
  let registeredModels: RouterChatModel[] = [];
  const startupWarnings: string[] = [];

  const choose = (
    models: readonly RouterChatModel[],
    source: CatalogSource,
    apiKey: string | undefined = resolveApiKey(),
    warn: (message: string) => void = () => {},
  ): RouterChatModel[] => {
    // Both lists are widened: a pin the discovered list lacks resolves from the
    // generated catalog, and skipping the override there would silently drop a
    // capability the user named -- for the one model they pinned.
    const chosen = selectModels(applyVisionOverride(models, visionIds), requested, {
      fallback: applyVisionOverride(ROUTER_MODELS, visionIds),
      // Entitlement is knowable only when a key discovered the list. A keyless
      // start can neither prove nor disprove a pin, so refusing one there would
      // break a session that has no way to check it.
      allowUnlisted: source === "fallback" || !apiKey,
    });
    // Checked against what actually registered, and on every registration: a
    // refresh can drop the model a stale id names, and a pin narrows the list.
    const unknownVision = unknownVisionIds(chosen, visionIds);
    if (unknownVision.length > 0) {
      warn(
        `[opendesign] OPENDESIGN_VISION_MODELS names ids this catalog does not register: ${unknownVision.join(", ")}`,
      );
    }
    return chosen;
  };

  /**
   * Pi's background refresh hook: restore is already covered by the snapshot
   * read at registration, so only the network phase does work. A failure keeps
   * the working list rather than breaking the session's model catalog.
   *
   * Pi runs this while the TUI is live (at startup and whenever the model
   * selector opens), so it stays silent: console output here draws over the
   * interactive interface.
   */
  async function refreshModels(context: RefreshModelsContext): Promise<RouterChatModel[]> {
    if (!context.allowNetwork || context.signal.aborted) return registeredModels;
    const apiKey = credentialApiKey(context.credential) ?? resolveApiKey();
    if (!apiKey) return registeredModels;
    try {
      const live = await fetchLiveCatalog({
        apiKey,
        baseUrl,
        signal: context.signal,
        timeoutMs: resolveCatalogTimeoutMs(),
      });
      if (context.signal.aborted) return registeredModels;
      const models = mergeCatalog(live);
      if (models.length === 0) return registeredModels;
      writeCachedCatalog(models, catalogCachePath(), { baseUrl, apiKey });
      const next = choose(models, "live", apiKey);
      registeredModels = next;
      return next;
    } catch {
      return registeredModels;
    }
  }

  const register = (
    models: readonly RouterChatModel[],
    source: CatalogSource,
    runtime: ProviderRuntime,
    warn?: (message: string) => void,
  ): void => {
    const chosen = choose(models, source, resolveApiKey(), warn);
    registeredModels = chosen;
    runtime.register(runtime.buildConfig({ models: chosen }));
  };

  // No network at registration: the snapshot or generated catalog is enough to
  // start, and Pi refreshes the live list in the background.
  const initial = loadCachedCatalog({ apiKey: resolveApiKey(), baseUrl });
  if (initial.warning) startupWarnings.push(`[opendesign] ${initial.source} catalog (${initial.warning})`);
  const initialModels = choose(initial.models, initial.source, resolveApiKey(), (message) =>
    startupWarnings.push(message),
  );
  registeredModels = initialModels;

  return defineProvider({
    id: OPENDESIGN_PROVIDER,
    name: "OpenDesign",
    baseUrl,
    api: "openai-completions",
    headers: { "user-agent": "pi-provider-opendesign" },
    credential: { kind: "env", variable: OPENDESIGN_API_KEY_ENV },
    models: initialModels,
    refreshModels,
    // Router keys do not expire; validating login keeps a bad key from
    // surfacing as a 401 on the first request.
    oauth: {
      name: "OpenDesign (API key)",
      login: createKeyLogin(),
      refreshToken: refreshKey,
      getApiKey,
    },
    hooks: {
      sessionStart: (ctx) => {
        for (const warning of startupWarnings) ctx.ui.notify(warning, "warning");
      },
    },
    commands: [
      {
        name: "opendesign-refresh",
        description: "Refresh the OpenDesign Router model catalog",
        handler: async (_args, ctx, runtime) => {
          await ctx.waitForIdle();
          // A refresh can fail at registration (a pin the router no longer offers,
          // for example). Report it and keep the working catalog instead of leaving
          // the command rejected and the session on a stale list.
          try {
            const fresh = await loadCatalog({
              apiKey: resolveApiKey(),
              baseUrl,
              timeoutMs: resolveCatalogTimeoutMs(),
            });
            register(fresh.models, fresh.source, runtime, (message) => ctx.ui.notify(message, "warning"));
            ctx.ui.notify(
              `OpenDesign catalog refreshed: ${fresh.models.length} models (${fresh.source}).`,
              "info",
            );
          } catch (error) {
            ctx.ui.notify(`OpenDesign catalog refresh failed: ${(error as Error).message}`, "error");
          }
        },
      },
    ],
    usage: {
      provider: OPENDESIGN_PROVIDER,
      aliases: ["open-design"],
      fetch: (options) =>
        fetchOpenDesignUsage({
          ...(options as FetchOpenDesignUsageOptions | undefined),
          fetchImpl: (options as FetchOpenDesignUsageOptions | undefined)?.fetchImpl ?? deps.fetch,
          now: deps.now,
          timeoutMs: deps.timeoutMs,
        }),
      command: {
        name: "opendesign-usage",
        description: "Show OpenDesign quota windows",
        format: (snapshot) => formatOpenDesignUsage(snapshot as QuotaSnapshot | null),
      },
    },
  });
}

export default async function opendesign(pi: ExtensionAPI): Promise<boolean> {
  if (process.env.OPENDESIGN_DISABLE?.trim() === "1") return false;
  return registerProviderSpec(pi, createOpenDesignSpec());
}
