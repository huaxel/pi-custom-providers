/**
 * The built-in provider catalog.
 *
 * Each entry is one ProviderSpec; registration, hooks, commands, and usage
 * wiring come from `registerProviderSpec`. Add a provider by adding a spec
 * here — no extension plumbing.
 */
import type { ProviderSpec } from "../lib/registry/spec.ts";
import { createCliProxyApiSpec } from "./cliproxyapi.ts";
import { createDlSpec } from "./dl.ts";
import { createFireworksSpec } from "./fireworks.ts";
import { createLiteLlmSpec } from "./litellm.ts";
import { createOpenAICompatibleSpec } from "./openai-compatible.ts";
import { createOpenDesignSpec } from "./opendesign.ts";
import { createRouterPlusSpec } from "./routerplus.ts";
import { createTarkaSpec } from "./tarka.ts";

/** Fresh specs, so environment and sign-in state are read at registration time. */
export function providerSpecs(): ProviderSpec[] {
  return [
    createFireworksSpec(),
    createTarkaSpec(),
    createRouterPlusSpec(),
    createOpenDesignSpec(),
    createDlSpec(),
    createLiteLlmSpec(),
    createCliProxyApiSpec(),
    createOpenAICompatibleSpec(),
  ];
}

export { createCliProxyApiSpec, CLIPROXYAPI_PROVIDER } from "./cliproxyapi.ts";
export {
  createDlExtension,
  createDlSpec,
} from "./dl.ts";
export { createFireworksSpec, default as fireworksProvider } from "./fireworks.ts";
export { createLiteLlmSpec, LITELLM_PROVIDER } from "./litellm.ts";
export { createOpenAICompatibleSpec, OPENAI_COMPATIBLE_PROVIDER } from "./openai-compatible.ts";
export { createOpenDesignSpec, default as opendesignProvider } from "./opendesign.ts";
export { createRouterPlusExtension, createRouterPlusSpec } from "./routerplus.ts";
export { createTarkaSpec, default as tarkaProvider } from "./tarka.ts";
