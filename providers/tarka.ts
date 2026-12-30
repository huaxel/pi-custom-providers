/**
 * Tarka provider spec: static tool-capable catalog, the verified compat flags,
 * seat-key retry behavior, and reasoning replay normalization.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerProviderSpec } from "../lib/registry/register.ts";
import { defineProvider, type ProviderSpec } from "../lib/registry/spec.ts";
import {
  TARKA_BASE_URL,
  TARKA_MODELS,
  TARKA_PROVIDER,
  streamTarka,
} from "../lib/tarka.ts";

export function createTarkaSpec(): ProviderSpec {
  return defineProvider({
    id: TARKA_PROVIDER,
    name: "Tarka",
    baseUrl: TARKA_BASE_URL,
    api: "openai-completions",
    credential: { kind: "stored" },
    models: TARKA_MODELS,
    streamSimple: streamTarka,
  });
}

export default function tarkaProvider(pi: ExtensionAPI): Promise<boolean> {
  return registerProviderSpec(pi, createTarkaSpec());
}
