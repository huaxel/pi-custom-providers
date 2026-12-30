/**
 * Custom model providers for Pi.
 *
 * One package bundles the providers that used to live as separate local
 * extensions in the dotfiles Pi setup:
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
 * The OpenDesign and RouterPlus usage bars register their fetchers in the
 * dynamic footer's usage-fetcher module when it is installed.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import dlProvider from "./lib/dl.ts";
import fireworksProvider from "./lib/fireworks.ts";
import opendesignProvider from "./lib/opendesign/index.ts";
import opendesignUsage from "./lib/opendesign-usage.ts";
import routerplusProvider from "./lib/routerplus.ts";
import routerplusUsage from "./lib/routerplus-usage.ts";
import tarkaProvider from "./lib/tarka.ts";

export default async function customProviders(pi: ExtensionAPI): Promise<void> {
  fireworksProvider(pi);
  tarkaProvider(pi);
  routerplusProvider(pi);
  await dlProvider(pi);
  await opendesignProvider(pi);
  await routerplusUsage(pi);
  await opendesignUsage(pi);
}
