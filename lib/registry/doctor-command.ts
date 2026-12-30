/**
 * `/provider-doctor` — probe registered providers without spending tokens.
 *
 * Defaults to providers with configured credentials; pass provider ids to focus
 * the probe, `--all` to include every registered provider, and `--usage` to
 * also call each provider's usage adapter.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { PROVIDER_FETCHERS } from "@juanbenjumea/pi-provider-usage-fetcher";

import {
  formatDoctorJson,
  formatDoctorReport,
  parseDoctorArgs,
  probeProvider,
  type DoctorTarget,
} from "./doctor.ts";
import type { ProviderSpec } from "./spec.ts";

export function registerDoctorCommand(
  pi: ExtensionAPI,
  specs: readonly ProviderSpec[],
): void {
  pi.registerCommand("provider-doctor", {
    description: "Probe provider auth, /models endpoint, compat flags, and usage adapters",
    handler: async (args, ctx) => {
      const { filters, all, checkUsage, deep, refresh, json } = parseDoctorArgs(args);
      const registry = ctx.modelRegistry;
      const specById = new Map(specs.map((spec) => [spec.id, spec]));
      const selected = registry.getRegisteredProviderIds().filter((id) => {
        if (filters.length > 0) {
          if (filters.includes(id.toLowerCase())) return true;
          const aliases = specById.get(id)?.aliases ?? [];
          return aliases.some((alias) => filters.includes(alias.toLowerCase()));
        }
        if (all) return true;
        return registry.getProviderAuthStatus(id).configured;
      });

      const targets: DoctorTarget[] = selected.map((id) => {
        const spec = specById.get(id);
        const chatModels = registry.getModelsOfType("chat", id);
        return {
          id,
          name: registry.getProviderDisplayName(id) ?? id,
          auth: registry.getProviderAuthStatus(id),
          models: chatModels.map((model) => ({
            id: model.id,
            reasoning: model.reasoning,
            compat: model.compat as Record<string, unknown> | undefined,
            baseUrl: model.baseUrl,
          })),
          resolveAuth: async (modelId) => {
            const model = registry.find(id, modelId) ?? chatModels[0];
            if (!model) return { ok: false, error: "no chat model registered" };
            const resolved = await registry.getApiKeyAndHeaders(model);
            if (!resolved.ok) return { ok: false, error: resolved.error };
            return {
              ok: true,
              apiKey: resolved.apiKey,
              headers: resolved.headers as Record<string, string> | undefined,
              baseUrl: resolved.baseUrl ?? model.baseUrl,
            };
          },
          usageAdapter: spec?.usage?.provider,
          refresh: async () => {
            const config = registry.getRegisteredProviderConfig(id);
            if (!config?.refreshModels) throw new Error("provider has no refreshModels hook");
            const models = await config.refreshModels({
              allowNetwork: true,
              force: true,
              signal: AbortSignal.timeout(10_000),
              publish: async () => true,
            });
            return { count: models.length };
          },
          complete: async (modelId) => {
            const model = registry.find(id, modelId) ?? chatModels[0];
            if (!model) return { ok: false, detail: "no chat model registered" };
            const startedAt = Date.now();
            try {
              const message = await registry.complete(
                model,
                {
                  messages: [
                    {
                      role: "user",
                      content: "Reply with the single word OK.",
                      timestamp: Date.now(),
                    },
                  ],
                },
                { maxTokens: 16 },
              );
              const latencyMs = Date.now() - startedAt;
              if (message.stopReason === "error" || message.errorMessage) {
                return { ok: false, detail: message.errorMessage ?? "provider error" };
              }
              const text = Array.isArray(message.content)
                ? message.content
                    .filter(
                      (part): part is { type: "text"; text: string } =>
                        part?.type === "text" && typeof (part as { text?: unknown }).text === "string",
                    )
                    .map((part) => part.text)
                    .join(" ")
                    .trim()
                : "";
              return { ok: true, detail: text.slice(0, 40) || message.stopReason || "empty", latencyMs };
            } catch (error) {
              return {
                ok: false,
                detail: error instanceof Error ? error.message : String(error),
              };
            }
          },
        };
      });

      const results = await Promise.all(
        targets.map((target) =>
          probeProvider(target, {
            checkUsage,
            deep,
            refresh,
            usageFetchers: PROVIDER_FETCHERS as Record<
              string,
              (options?: unknown) => Promise<unknown>
            >,
          }),
        ),
      );
      ctx.ui.notify(json ? formatDoctorJson(results) : formatDoctorReport(results), "info");
    },
  });
}
