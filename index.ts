/**
 * Custom model providers for Pi.
 *
 * The package is a catalog of ProviderSpecs (`providers/`) registered by one
 * shared runtime (`lib/registry/`):
 *
 * - Fireworks (Nexus): authenticates the built-in Fireworks provider with the
 *   Nexus keychain key and filters its catalog to what the account can call.
 * - Tarka: registers the Tarka inference endpoint, its catalog, and seat-key
 *   retry behavior.
 * - RouterPlus: registers the RouterPlus endpoint and discovers its catalog.
 * - OpenDesign: registers the OpenDesign Router endpoint with API-key login and
 *   live catalog discovery.
 * - dl: registers Directionally Local's plan models, with limit fallback.
 *
 * Usage bars for RouterPlus and OpenDesign come from the shared
 * `@juanbenjumea/pi-provider-usage-fetcher` registry that the footer reads;
 * each spec contributes its adapter id and aliases there.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerDoctorCommand } from "./lib/registry/doctor-command.ts";
import { registerProviderSpecs } from "./lib/registry/register.ts";
import { providerSpecs } from "./providers/index.ts";

export default async function customProviders(pi: ExtensionAPI): Promise<string[]> {
  const specs = providerSpecs();
  const registered = await registerProviderSpecs(pi, specs);
  registerDoctorCommand(pi, specs);
  return registered;
}
