/**
 * Directionally Local (dl) provider spec.
 *
 * The key comes from `dl login` (or DL_API_KEY / DL_BASE_URL), the catalog from
 * GET /v1/models, and the provider is registered once the key exists — at
 * startup or from `/dl-relogin` after a later sign-in. A 402/429 from another
 * provider switches the session to dl's default model once, unless dl's weekly
 * budget is already spent.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerProviderSpec } from "../lib/registry/register.ts";
import { defineProvider, type ProviderRuntime, type ProviderSpec } from "../lib/registry/spec.ts";
import {
  DEFAULT_BASE_URL,
  FALLBACK_MODELS,
  LIMIT_STATUSES,
  PROVIDER_ID,
  USAGE_TIMEOUT_MS,
  dlBudgetExhausted,
  dlKeyPath,
  fetchDlModels,
  fetchDlUsage,
  formatUsage,
  modelDefinition,
  pickFallbackTarget,
  planModelName,
  providerName,
  readDlCredential,
  type DlExtensionDeps,
  type DlKey,
  type DlModel,
} from "../lib/dl.ts";

export function createDlSpec(deps: DlExtensionDeps = {}): ProviderSpec {
  const env = deps.env ?? process.env;
  const keyPath = deps.keyPath ?? dlKeyPath(env);
  let credential: DlKey | undefined;
  let models: DlModel[] = [...FALLBACK_MODELS];
  let target = pickFallbackTarget(models);
  let active = false;
  let pendingContinue = false;

  const modelDefs = () => models.map((model) => modelDefinition(model, credential?.plan));

  async function discover(current: DlKey): Promise<DlModel[]> {
    try {
      const listed = await fetchDlModels(current.baseUrl, current.key, deps);
      return listed.length > 0 ? listed : [...FALLBACK_MODELS];
    } catch {
      return [...FALLBACK_MODELS];
    }
  }

  function activate(runtime: ProviderRuntime, current: DlKey): void {
    credential = current;
    runtime.register(
      runtime.buildConfig({
        credential: {
          apiKey: current.key,
          baseUrl: current.baseUrl,
          name: providerName(current.plan),
        },
        models: modelDefs(),
      }),
    );
    active = true;
  }

  return defineProvider({
    id: PROVIDER_ID,
    name: (dynamic) => dynamic?.name ?? providerName(credential?.plan),
    baseUrl: (_env, dynamic) =>
      `${dynamic?.baseUrl ?? credential?.baseUrl ?? DEFAULT_BASE_URL}/v1`,
    api: "openai-completions",
    headers: { "x-dl-harness": "pi" },
    credential: {
      kind: "dynamic",
      resolve: async (currentEnv) => {
        credential = await readDlCredential(keyPath, currentEnv);
        if (!credential) return undefined;
        return {
          apiKey: credential.key,
          baseUrl: credential.baseUrl,
          name: providerName(credential.plan),
        };
      },
    },
    models: FALLBACK_MODELS.map((model) => modelDefinition(model, null)),
    refreshModels: async (context) => {
      const current = credential;
      if (!current) return modelDefs();
      // Pi calls refreshModels with allowNetwork:false to restore cached state.
      // The catalog is already known, so return it without a second request.
      if (context.allowNetwork === false || context.signal?.aborted) return modelDefs();
      const fresh = await fetchDlModels(current.baseUrl, current.key, deps, context.signal);
      if (fresh.length === 0) throw new Error("dl returned no models");
      models = fresh;
      target = pickFallbackTarget(fresh);
      return modelDefs();
    },
    hooks: {
      init: async (runtime) => {
        if (!credential) return;
        models = await discover(credential);
        target = pickFallbackTarget(models);
        activate(runtime, credential);
      },
      afterProviderResponse: async (event, ctx, runtime) => {
        try {
          if (ctx.model?.provider === PROVIDER_ID) return;
          if (!LIMIT_STATUSES.includes(event.status)) return;
          const fallback = target;
          if (!fallback) return;
          const model = ctx.modelRegistry?.find(PROVIDER_ID, fallback.id);
          if (!model) return;
          // Never switch to dl when its own weekly budget is already spent: the
          // fallback would only fail and strand the user on dl.
          if (credential) {
            try {
              const usage = await fetchDlUsage(credential.baseUrl, credential.key, deps);
              if (dlBudgetExhausted(usage)) {
                ctx.ui?.notify(
                  `dl's weekly budget is exhausted; staying on ${ctx.model?.provider ?? "the current provider"}.`,
                  "warning",
                );
                return;
              }
            } catch {
              // If dl usage cannot be read, keep the existing switch behavior.
            }
          }
          if (await runtime.pi.setModel(model)) {
            pendingContinue = runtime.pi.getSettings?.()?.retry?.enabled === false;
            ctx.ui?.notify(
              `Pi hit the provider's limit and continued on dl (${planModelName(fallback)}).`,
              "info",
            );
          }
        } catch {
          // Never break the failed turn because the fallback could not switch.
        }
      },
      agentBeforeSettle: (event, ctx) => {
        if (!pendingContinue) return undefined;
        pendingContinue = false;
        if (event.outcome !== "error") return undefined;
        if (ctx.model?.provider !== PROVIDER_ID) return undefined;
        return {
          entries: [
            ...event.entries,
            {
              type: "custom_message" as const,
              customType: "dl-limit-continue",
              content:
                "The previous response failed because the model provider returned a usage or rate limit error. " +
                "Continue and answer the previous user message on this model.",
              display: false,
            },
          ],
          continue: true,
        };
      },
    },
    commands: [
      {
        name: "dl-relogin",
        description: "Reload the dl key after `dl login` (or after setting DL_API_KEY)",
        handler: async (_args, ctx, runtime) => {
          const notify = (message: string, type?: "info" | "warning" | "error") =>
            ctx.ui?.notify?.(message, type);
          try {
            const fresh = await readDlCredential(keyPath, env);
            if (!fresh) {
              notify("No dl key found. Run `dl login` in a terminal, then /dl-relogin.", "warning");
              return;
            }
            if (active && credential?.key === fresh.key && credential?.baseUrl === fresh.baseUrl) {
              notify(`dl key already loaded (${providerName(fresh.plan)}).`, "info");
              return;
            }
            const wasActive = active;
            models = await discover(fresh);
            target = pickFallbackTarget(models);
            activate(runtime, fresh);
            notify(
              wasActive
                ? `dl key reloaded (${providerName(fresh.plan)}).`
                : `dl provider ready (${providerName(fresh.plan)}).`,
              "info",
            );
          } catch (error) {
            notify(
              `Could not reload dl key: ${error instanceof Error ? error.message : String(error)}`,
              "error",
            );
          }
        },
      },
      {
        name: "dl-usage",
        description: "Show remaining dl subscription budget this week",
        handler: async (_args, ctx) => {
          const notify = (message: string, type?: "info" | "warning" | "error") =>
            ctx.ui?.notify?.(message, type);
          try {
            const current = (await readDlCredential(keyPath, env)) ?? credential;
            if (!current) {
              notify("No dl key found. Run `dl login` or set DL_API_KEY.", "warning");
              return;
            }
            const payload = await fetchDlUsage(current.baseUrl, current.key, {
              ...deps,
              timeoutMs: USAGE_TIMEOUT_MS,
            });
            const summary = formatUsage(payload);
            if (!summary) {
              notify("dl did not return a usable usage summary.", "warning");
              return;
            }
            notify(summary, "info");
          } catch (error) {
            notify(
              `Could not read dl usage: ${error instanceof Error ? error.message : String(error)}`,
              "error",
            );
          }
        },
      },
    ],
    usage: { provider: PROVIDER_ID },
  });
}

export function createDlExtension(deps: DlExtensionDeps = {}) {
  return function registerDl(pi: ExtensionAPI): Promise<boolean> {
    return registerProviderSpec(pi, createDlSpec(deps), deps.env);
  };
}

export default createDlExtension();
