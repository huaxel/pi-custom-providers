/**
 * The built-in provider catalog.
 *
 * Each entry is one ProviderSpec; registration, hooks, commands, and usage
 * wiring come from `registerProviderSpec`. Add a provider by adding a spec
 * here — no extension plumbing.
 */
import type { ProviderSpec } from "../lib/registry/spec.ts";
import { createCheaperInferenceSpec } from "./cheaper-inference.ts";
import { createCliProxyApiSpec } from "./cliproxyapi.ts";
import { createClineSpecs } from "./cline.ts";
import { createCommandCodeSpec } from "./command-code.ts";
import { createDlSpec } from "./dl.ts";
import { createFireworksSpec } from "./fireworks.ts";
import { createFreeAISpec } from "./freeai.ts";
import { createLiteLlmSpec } from "./litellm.ts";
import { createOpenAICompatibleSpec } from "./openai-compatible.ts";
import { createOpenDesignSpec } from "./opendesign.ts";
import { createOpenferenceSpec } from "./openference.ts";
import { createRouterPlusSpec } from "./routerplus.ts";
import { createSyntheticSpec } from "./synthetic.ts";
import { createTarkaSpec } from "./tarka.ts";
import { createUmansSpec } from "./umans.ts";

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
    ...createClineSpecs(),
    createCommandCodeSpec(),
    createOpenferenceSpec(),
    createSyntheticSpec(),
    createUmansSpec(),
    createCheaperInferenceSpec(),
    createFreeAISpec(),
  ];
}

export { createCheaperInferenceSpec, CHEAPER_INFERENCE_PROVIDER } from "./cheaper-inference.ts";
export { createCliProxyApiSpec, CLIPROXYAPI_PROVIDER } from "./cliproxyapi.ts";
export { createClinePassSpec, createClineSpec, createClineSpecs, CLINE_PASS_PROVIDER, CLINE_PROVIDER } from "./cline.ts";
export { createCommandCodeSpec, COMMAND_CODE_PROVIDER } from "./command-code.ts";
export {
  createDlExtension,
  createDlSpec,
} from "./dl.ts";
export { createFireworksSpec, default as fireworksProvider } from "./fireworks.ts";
export { createFreeAISpec, FREEAI_PROVIDER } from "./freeai.ts";
export { createLiteLlmSpec, LITELLM_PROVIDER } from "./litellm.ts";
export { createOpenAICompatibleSpec, OPENAI_COMPATIBLE_PROVIDER } from "./openai-compatible.ts";
export { createOpenDesignSpec, default as opendesignProvider } from "./opendesign.ts";
export { createOpenferenceSpec, OPENFERENCE_PROVIDER } from "./openference.ts";
export { createRouterPlusExtension, createRouterPlusSpec } from "./routerplus.ts";
export { createSyntheticSpec, SYNTHETIC_PROVIDER } from "./synthetic.ts";
export { createTarkaSpec, default as tarkaProvider } from "./tarka.ts";
export { createUmansSpec, default as umansProvider, UMANS_PROVIDER } from "./umans.ts";
