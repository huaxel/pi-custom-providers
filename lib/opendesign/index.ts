/**
 * OpenDesign Router provider module.
 *
 * The provider itself is declared as a ProviderSpec in `providers/opendesign.ts`;
 * this entry keeps the module's public surface for callers and tests.
 */
export {
  createOpenDesignSpec,
  default,
  formatOpenDesignUsage,
  type OpenDesignUsageDeps,
} from "../../providers/opendesign.ts";

export { KEY_NEVER_EXPIRES, createKeyLogin, getApiKey, refreshKey } from "./auth.ts";

export {
  CATALOG_CACHE_FILE,
  CATALOG_TIMEOUT_MS,
  catalogCachePath,
  fetchLiveCatalog,
  loadCachedCatalog,
  loadCatalog,
  mergeCatalog,
  readCachedCatalog,
  resolveApiKey,
  resolveBaseUrl,
  resolveCatalogTimeoutMs,
  applyVisionOverride,
  parseVisionOverrides,
  selectModels,
  unknownVisionIds,
  toModelConfig,
  writeCachedCatalog,
  type LiveModelInfo,
} from "./catalog.ts";

export {
  OPENDESIGN_API_KEY_ENV,
  OPENDESIGN_BASE_URL,
  OPENDESIGN_MODEL_ENV,
  OPENDESIGN_VISION_MODELS_ENV,
  OPENDESIGN_PROVIDER,
  ROUTER_MODELS,
  ROUTER_MODEL_IDS,
  type RouterChatModel,
} from "./models.ts";
