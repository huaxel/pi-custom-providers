/**
 * Fireworks (Nexus) provider spec.
 *
 * Overrides Pi's built-in Fireworks provider with only an `apiKey` command and
 * a catalog filter, so the built-in models and their metadata stay as Pi ships
 * them. Registration is skipped when Nexus is not installed.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  FIREWORKS_PROVIDER,
  expiryWarning,
  keepOfferedModels,
  loadStoredFireworksModels,
  nexusCatalogIds,
  nexusKeyCommand,
  readKeyExpiry,
  shortPickerModels,
} from "../lib/fireworks.ts";
import { registerProviderSpec } from "../lib/registry/register.ts";
import { defineProvider, type ChatModelSpec, type ProviderSpec } from "../lib/registry/spec.ts";

export function createFireworksSpec(): ProviderSpec {
  // Register the stored catalog with short ids immediately; Pi's own refresh
  // would otherwise leave the full resource ids visible for the first seconds
  // of a session, making short-id pools skip this provider.
  const stored = loadStoredFireworksModels() as Array<Record<string, unknown> & { id: string }> | undefined;
  const offered = stored ? nexusCatalogIds() : undefined;
  const startupModels = stored ? shortPickerModels(offered ? keepOfferedModels(stored, offered) : stored) : [];
  return defineProvider({
    id: FIREWORKS_PROVIDER,
    name: "Nexus",
    credential: { kind: "config", resolve: () => nexusKeyCommand() },
    ...(startupModels.length > 0 ? { models: startupModels as unknown as ChatModelSpec[] } : {}),
    refreshModels: (context) => {
      const stored = context.stored?.models ?? [];
      if (stored.length === 0) return Promise.resolve([]);
      const offered = nexusCatalogIds();
      // Without a catalog there is nothing to filter on, so leave Pi's list as is.
      const models = offered ? keepOfferedModels(stored, offered) : stored;
      // Pi's built-in rows carry full resource paths; Nexus accepts the short
      // slug and the picker reads far better with it.
      return Promise.resolve(shortPickerModels(models) as unknown as ChatModelSpec[]);
    },
    hooks: {
      sessionStart: (ctx) => {
        const warning = expiryWarning(readKeyExpiry());
        if (warning) ctx.ui.notify(warning, "warning");
      },
    },
    usage: { provider: "fireworks" },
  });
}

export default function fireworksProvider(pi: ExtensionAPI): Promise<boolean> {
  return registerProviderSpec(pi, createFireworksSpec());
}
