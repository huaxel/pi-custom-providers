/**
 * RouterPlus provider spec: endpoint, public catalog discovery, fallback model,
 * and the usage command/bar backed by the shared usage fetcher.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import {
  fetchRouterPlusUsage,
  recordRouterPlusHeaders,
  routerPlusHeaderState,
  type QuotaSnapshot,
  type RouterPlusUsageOptions,
} from "@juanbenjumea/pi-provider-usage-fetcher";

import { registerProviderSpec } from "../lib/registry/register.ts";
import { defineProvider, type ProviderSpec } from "../lib/registry/spec.ts";
import {
  FALLBACK_MODELS,
  ROUTERPLUS_CATALOG_URL,
  ROUTERPLUS_PROVIDER,
  ROUTERPLUS_REFRESH_INTERVAL_MS,
  fromStoredModel,
  isPassKeyLabel,
  parseInputModalities,
  parseKeyLabel,
  parseRouterPlusCatalog,
  passBilledModelIds,
  routerplusBaseUrl,
  toStoredModel,
  type RouterPlusDeps,
  type RouterPlusModel,
} from "../lib/routerplus.ts";

export interface RouterPlusUsageDeps {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  agentDir?: string;
  sessionFile?: string;
}

/** One-line summary for the /routerplus-usage command. */
export function formatRouterPlusUsage(snapshot: QuotaSnapshot): string {
  if (snapshot.error) return `RouterPlus usage unavailable: ${snapshot.error}`;
  const lines = [`RouterPlus${snapshot.plan ? ` · ${snapshot.plan}` : ""}`];
  for (const window of snapshot.windows) {
    lines.push(`${window.label}: ${Math.round(window.usedPercent)}% used`);
  }
  if (snapshot.credits?.balance !== undefined) {
    lines.push(`Credit balance: $${snapshot.credits.balance}`);
  }
  const state = routerPlusHeaderState();
  if (state.last?.remainingRpm !== undefined) lines.push(`Remaining RPM: ${state.last.remainingRpm}`);
  if (state.last?.remainingTpm !== undefined) lines.push(`Remaining TPM: ${state.last.remainingTpm}`);
  return lines.join("\n");
}

function credentialApiKey(credential: RefreshModelsContext["credential"]): string | undefined {
  if (!credential) return undefined;
  if (credential.type === "api_key") return credential.key?.trim() || undefined;
  return credential.access?.trim() || undefined;
}

async function fetchJson(url: string, init: RequestInit, fetchImpl: typeof fetch): Promise<unknown> {
  const response = await fetchImpl(url, init);
  if (!response.ok) throw new Error(`RouterPlus request failed (${response.status})`);
  return response.json();
}

export function createRouterPlusSpec(
  deps: RouterPlusDeps & RouterPlusUsageDeps = {},
): ProviderSpec {
  const env = deps.env ?? process.env;
  const baseUrl = routerplusBaseUrl(env);
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  let models: RouterPlusModel[] = [...FALLBACK_MODELS];

  /** GET a key-scoped metadata endpoint; undefined when absent or failing. */
  async function keyedJson(
    pathname: string,
    key: string | undefined,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (!key) return undefined;
    return fetchJson(
      `${baseUrl}${pathname}`,
      { headers: { accept: "application/json", authorization: `Bearer ${key}` }, signal },
      fetchImpl,
    ).catch(() => undefined);
  }

  /**
   * Catalog ids the current key can actually call, or undefined when that is
   * unknown. A Pass key only pays for the models its pass covers; every other
   * catalog model is admitted by the gateway and then refused with 429
   * insufficient_quota. Coverage comes from the pass-billed attempts in
   * GET /v1/usage — when that window is empty the scope stays unknown and the
   * catalog is left alone rather than hiding models that may well work.
   */
  async function resolveCallableIds(
    key: string | undefined,
    signal: AbortSignal,
  ): Promise<Set<string> | undefined> {
    if (!key) return undefined;
    const keyInfo = await keyedJson("/key", key, signal);
    if (!isPassKeyLabel(parseKeyLabel(keyInfo))) return undefined;
    const covered = passBilledModelIds(await keyedJson("/usage", key, signal));
    return covered.length > 0 ? new Set(covered) : undefined;
  }

  async function refresh(context: RefreshModelsContext): Promise<RouterPlusModel[]> {
    const stored = (context.stored?.models ?? [])
      .filter((model) => model.provider === ROUTERPLUS_PROVIDER)
      .map(fromStoredModel)
      .filter((model): model is RouterPlusModel => model !== undefined);
    if (stored.length > 0) models = stored;
    if (!context.allowNetwork || context.signal.aborted) return models;

    const checkedAt = context.stored?.checkedAt;
    const fresh =
      stored.length > 0 &&
      !context.force &&
      typeof checkedAt === "number" &&
      now() - checkedAt < ROUTERPLUS_REFRESH_INTERVAL_MS;
    const key = credentialApiKey(context.credential);

    /** Adopt a catalog, persisting it for the next start. */
    async function adopt(next: RouterPlusModel[]): Promise<RouterPlusModel[]> {
      models = next;
      await context.publish({
        persist: { models: next.map((model) => toStoredModel(model, baseUrl)), checkedAt: now() },
        update: () => {
          models = next;
        },
      });
      return models;
    }

    const within = (list: RouterPlusModel[], callable: Set<string> | undefined): RouterPlusModel[] =>
      callable ? list.filter((model) => callable.has(model.id)) : list;

    try {
      // The key scope costs one small call and must apply even to a cached
      // catalog: a catalog cached before scoping existed would otherwise keep
      // offering models this key cannot call until the cache expires.
      const callable = await resolveCallableIds(key, context.signal);
      if (context.signal.aborted) return models;

      if (fresh) {
        const scoped = within(stored, callable);
        if (scoped.length === 0 || scoped.length === stored.length) return models;
        return await adopt(scoped);
      }

      const [catalog, deployments] = await Promise.all([
        fetchJson(
          ROUTERPLUS_CATALOG_URL,
          { headers: { accept: "application/json" }, signal: context.signal },
          fetchImpl,
        ),
        keyedJson("/models", key, context.signal),
      ]);
      if (context.signal.aborted) return models;
      const discovered = parseRouterPlusCatalog(catalog, parseInputModalities(deployments));
      if (discovered.length === 0) return models;
      const scoped = within(discovered, callable);
      return await adopt(scoped.length > 0 ? scoped : discovered);
    } catch {
      // Keep the previous/fallback list when the network refresh fails.
      return models;
    }
  }

  return defineProvider({
    id: ROUTERPLUS_PROVIDER,
    name: "RouterPlus",
    baseUrl,
    api: "openai-completions",
    credential: { kind: "env", variable: "ROUTERPLUS_API_KEY" },
    models: FALLBACK_MODELS,
    refreshModels: refresh,
    usage: {
      provider: ROUTERPLUS_PROVIDER,
      aliases: ["router-plus"],
      fetch: (options) =>
        fetchRouterPlusUsage({
          ...(options as RouterPlusUsageOptions | undefined),
          fetchImpl: (options as RouterPlusUsageOptions | undefined)?.fetchImpl ?? deps.fetch,
          env: deps.env,
          now: deps.now,
          agentDir: deps.agentDir,
          sessionFile: deps.sessionFile,
        }),
      command: {
        name: "routerplus-usage",
        description: "Show RouterPlus balance, pass usage and rate limits",
        format: (snapshot) => formatRouterPlusUsage(snapshot as QuotaSnapshot),
      },
      onResponseHeaders: (headers) => recordRouterPlusHeaders(headers, now()),
    },
  });
}

export function createRouterPlusExtension(deps: RouterPlusDeps & RouterPlusUsageDeps = {}) {
  return function routerplusProvider(pi: ExtensionAPI): Promise<boolean> {
    return registerProviderSpec(pi, createRouterPlusSpec(deps), deps.env);
  };
}

export default createRouterPlusExtension();
