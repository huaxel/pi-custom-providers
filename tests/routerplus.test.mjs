// Metadata and dynamic-discovery checks for the RouterPlus provider extension.
// Run from the repo root: npm test
import assert from "node:assert/strict";


const routerplusLib = await import(new URL("../lib/routerplus.ts", import.meta.url));
const routerplus = { ...routerplusLib, ...(await import(new URL("../providers/routerplus.ts", import.meta.url))) };

// --- static registration / parsing -----------------------------------------
let registered;
routerplus.default({
  registerProvider(id, config) {
    registered = { id, config };
  },
  registerCommand() {}, on() {},
});

assert.equal(registered.id, "routerplus");
assert.equal(registered.config.name, "RouterPlus");
assert.equal(registered.config.baseUrl, "https://api.routerplus.com/v1");
assert.equal(registered.config.apiKey, "$ROUTERPLUS_API_KEY");
assert.equal(registered.config.api, "openai-completions");
assert.equal(typeof registered.config.refreshModels, "function");
assert.equal(registered.config.getDefaultModelId, undefined);

const fallback = registered.config.models[0];
assert.equal(fallback.type, "chat");
assert.equal(fallback.id, "deepseek/deepseek-v4.1-flash-1214");
assert.equal(fallback.reasoning, true);
assert.deepEqual(fallback.input, ["text", "image"]);
assert.equal(fallback.contextWindow, 1_040_000);
assert.equal(fallback.maxTokens, 943_718);
assert.deepEqual(fallback.cost, { input: 0.14, output: 0.22, cacheRead: 0.006, cacheWrite: 0 });

assert.equal(
  routerplus.routerplusBaseUrl({ ROUTERPLUS_BASE_URL: " https://proxy.example/v1/ " }),
  "https://proxy.example/v1",
);
assert.equal(routerplus.routerplusBaseUrl({}), "https://api.routerplus.com/v1");
assert.equal(routerplus.routerplusBaseUrl({ ROUTERPLUS_BASE_URL: "   " }), "https://api.routerplus.com/v1");

const modalities = routerplus.parseInputModalities({
  data: [
    { id: "vision-model", architecture: { input_modalities: ["text", "image"] } },
    { id: "text-model", architecture: { input_modalities: ["text"] } },
  ],
});
assert.deepEqual(modalities.get("vision-model"), ["text", "image"]);
assert.deepEqual(modalities.get("text-model"), ["text"]);

const parsed = routerplus.parseRouterPlusCatalog(
  {
    models: [
      {
        id: "vision-model",
        display_name: "Vision Model",
        output_modalities: ["text"],
        context_length: 200000,
        max_output_tokens: 32000,
        pricing_usd_per_million: { prompt: "0.5", completion: "1.5", cached_prompt: "0.1", cache_write: "0.2" },
      },
      {
        id: "image-model",
        display_name: "Image Model",
        output_modalities: ["image"],
        context_length: 1000,
        max_output_tokens: 1000,
        pricing_usd_per_million: { prompt: "1", completion: "0" },
      },
      {
        id: "minimal-model",
        display_name: "Minimal Model",
        output_modalities: ["text"],
        context_length: 64000,
        pricing_usd_per_million: { prompt: "0", completion: "0" },
      },
    ],
  },
  modalities,
);
assert.deepEqual(parsed.map((model) => model.id), ["vision-model", "minimal-model"]);
assert.deepEqual(parsed[0], {
  type: "chat",
  id: "vision-model",
  name: "Vision Model",
  reasoning: false,
  input: ["text", "image"],
  cost: { input: 0.5, output: 1.5, cacheRead: 0.1, cacheWrite: 0.2 },
  contextWindow: 200000,
  maxTokens: 32000,
});
assert.equal(parsed[1].maxTokens, 16384);
assert.deepEqual(parsed[1].input, ["text"]);

// --- cached, non-blocking refresh ------------------------------------------
const calls = [];
let now = 1_000_000;
const catalogPayload = {
  models: [
    {
      id: "acme/chat-1",
      display_name: "Acme Chat 1",
      output_modalities: ["text"],
      context_length: 100000,
      max_output_tokens: 20000,
      pricing_usd_per_million: { prompt: "0.1", completion: "0.2", cached_prompt: "0.01" },
    },
  ],
};
const v1Payload = {
  data: [{ id: "acme/chat-1", architecture: { input_modalities: ["text", "image"] } }],
};
const fakeFetch = async (url) => {
  calls.push(String(url));
  if (String(url).includes("api/models.json")) {
    return { ok: true, status: 200, json: async () => catalogPayload };
  }
  return { ok: true, status: 200, json: async () => v1Payload };
};

let testRegistered;
routerplus.createRouterPlusExtension({
  fetch: fakeFetch,
  env: {},
  now: () => now,
})({ registerProvider(id, config) { testRegistered = config; }, registerCommand() {}, on() {} });

function context(overrides = {}) {
  const publications = [];
  return {
    allowNetwork: false,
    signal: new AbortController().signal,
    publish: async (publication) => { publications.push(publication); return true; },
    publications,
    ...overrides,
  };
}

// Offline startup with no cache: fallback only, zero network.
let ctx = context();
let models = await testRegistered.refreshModels(ctx);
assert.equal(calls.length, 0);
assert.equal(models.length, 1);
assert.equal(models[0].id, "deepseek/deepseek-v4.1-flash-1214");

// Offline startup with cache: restore cached models, zero network.
const cachedModel = {
  ...parsed[0],
  id: "acme/chat-1",
  name: "Acme Chat 1",
  provider: "routerplus",
  api: "openai-completions",
  baseUrl: "https://api.routerplus.com/v1",
};
ctx = context({
  stored: { models: [cachedModel], checkedAt: now - 1000 },
});
models = await testRegistered.refreshModels(ctx);
assert.equal(calls.length, 0);
assert.deepEqual(models.map((model) => model.id), ["acme/chat-1"]);
assert.equal(models[0].provider, undefined, "stored provider fields are stripped");

// Network refresh discovers catalog + modalities once and persists them.
ctx = context({
  allowNetwork: true,
  credential: { type: "api_key", key: "test-key" },
});
models = await testRegistered.refreshModels(ctx);
assert.equal(calls.length, 3, "catalog, /models and /key");
assert.ok(calls.some((url) => url === routerplus.ROUTERPLUS_CATALOG_URL));
assert.ok(calls.some((url) => url === "https://api.routerplus.com/v1/models"));
assert.ok(calls.some((url) => url === "https://api.routerplus.com/v1/key"));
assert.ok(!calls.some((url) => url.endsWith("/usage")), "a non-pass key never needs /usage");
assert.deepEqual(models.map((model) => model.id), ["acme/chat-1"]);
assert.deepEqual(models[0].input, ["text", "image"]);
assert.equal(models[0].reasoning, false);
assert.equal(ctx.publications.length, 1);
assert.equal(ctx.publications[0].persist.checkedAt, now);
assert.equal(ctx.publications[0].persist.models[0].provider, "routerplus");
assert.equal(ctx.publications[0].persist.models[0].api, "openai-completions");

// Fresh persisted cache skips the catalog download, but still asks the key
// about its scope: that answer can shrink a cache written by an older build.
calls.length = 0;
ctx = context({
  allowNetwork: true,
  credential: { type: "api_key", key: "test-key" },
  stored: { models: ctx.publications[0].persist.models, checkedAt: now - 1000 },
});
models = await testRegistered.refreshModels(ctx);
assert.deepEqual(calls, ["https://api.routerplus.com/v1/key"], "only the key scope call");
assert.equal(ctx.publications.length, 0, "an unchanged catalog is not republished");
assert.deepEqual(models.map((model) => model.id), ["acme/chat-1"]);

// Stale cache fetches again.
calls.length = 0;
now += routerplus.ROUTERPLUS_REFRESH_INTERVAL_MS + 1;
ctx = context({
  allowNetwork: true,
  credential: { type: "api_key", key: "test-key" },
  stored: { models: ctx.publications[0]?.persist.models ?? [cachedModel], checkedAt: now - routerplus.ROUTERPLUS_REFRESH_INTERVAL_MS - 1 },
});
models = await testRegistered.refreshModels(ctx);
assert.equal(calls.length, 3);
assert.deepEqual(models.map((model) => model.id), ["acme/chat-1"]);

// Network failure keeps the last known models without throwing.
calls.length = 0;
const failing = routerplus.createRouterPlusExtension({
  fetch: async (url) => { calls.push(String(url)); return { ok: false, status: 503, json: async () => ({}) }; },
  env: {},
  now: () => now,
});
let failRegistered;
failing({ registerProvider(id, config) { failRegistered = config; }, registerCommand() {}, on() {} });
ctx = context({ allowNetwork: true, credential: { type: "api_key", key: "test-key" } });
models = await failRegistered.refreshModels(ctx);
assert.equal(calls.length, 3);
assert.equal(models[0].id, "deepseek/deepseek-v4.1-flash-1214");
assert.equal(ctx.publications.length, 0);

// --- Pass keys only advertise the models the pass covers --------------------
assert.equal(routerplus.parseKeyLabel({ data: { label: "DeepSeek Pass" } }), "DeepSeek Pass");
assert.equal(routerplus.parseKeyLabel({ data: {} }), undefined);
assert.equal(routerplus.parseKeyLabel(null), undefined);
assert.equal(routerplus.isPassKeyLabel("DeepSeek Pass"), true);
assert.equal(routerplus.isPassKeyLabel("pay-as-you-go"), false);
assert.equal(routerplus.isPassKeyLabel(undefined), false);

const passCatalog = [
  { ...parsed[0], id: "deepseek/deepseek-v4.1-flash-1214" },
  { ...parsed[0], id: "z-ai/glm-5.3" },
  { ...parsed[0], id: "claude-opus-5" },
];
assert.deepEqual(
  routerplus.passBilledModelIds({
    recent_attempts: [
      { model: "z-ai/glm-5.3", price_snapshot_id: "pass:glm-2026-12" },
      { model: "claude-opus-5", price_snapshot_id: null },
    ],
  }),
  ["z-ai/glm-5.3"],
  "only models the gateway actually billed to a pass",
);
assert.deepEqual(
  routerplus.passBilledModelIds(undefined),
  [],
  "no usage window means unknown coverage, not empty coverage",
);

const passCatalogPayload = {
  models: [
    {
      id: "deepseek/deepseek-v4.1-flash-1214",
      display_name: "DeepSeek V4.1 Flash 1214",
      output_modalities: ["text"],
      context_length: 100000,
      max_output_tokens: 20000,
      pricing_usd_per_million: { prompt: "0.1", completion: "0.2" },
    },
    {
      id: "claude-opus-5",
      display_name: "Claude Opus 5",
      output_modalities: ["text"],
      context_length: 1000000,
      max_output_tokens: 128000,
      pricing_usd_per_million: { prompt: "1", completion: "2" },
    },
  ],
};

const passCalls = [];
const passFetch = async (url) => {
  const target = String(url);
  passCalls.push(target);
  if (target.includes("api/models.json")) return { ok: true, status: 200, json: async () => passCatalogPayload };
  if (target.endsWith("/key")) return { ok: true, status: 200, json: async () => ({ data: { label: "DeepSeek Pass" } }) };
  if (target.endsWith("/usage")) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        recent_attempts: [
          { model: "deepseek/deepseek-v4.1-flash-1214", price_snapshot_id: "pass:deepseek-peak-2026-12", outcome: "completed" },
          { model: "claude-opus-5", price_snapshot_id: null, outcome: "rejected" },
        ],
      }),
    };
  }
  return { ok: true, status: 200, json: async () => ({ data: [] }) };
};

const passExtension = routerplus.createRouterPlusExtension({ fetch: passFetch, env: {}, now: () => now });
let passRegistered;
passExtension({ registerProvider(id, config) { passRegistered = config; }, registerCommand() {}, on() {} });

// A pass key publishes only the covered model, so /model offers no 429 targets.
ctx = context({ allowNetwork: true, credential: { type: "api_key", key: "tm_vk_test" } });
models = await passRegistered.refreshModels(ctx);
assert.deepEqual(models.map((model) => model.id), ["deepseek/deepseek-v4.1-flash-1214"]);
assert.ok(passCalls.includes("https://api.routerplus.com/v1/key"));
assert.ok(passCalls.includes("https://api.routerplus.com/v1/usage"));
assert.equal(ctx.publications.length, 1);
assert.deepEqual(
  ctx.publications[0].persist.models.map((model) => model.id),
  ["deepseek/deepseek-v4.1-flash-1214"],
  "the persisted catalog is scoped too",
);

// A pass whose coverage is unknown fails open rather than hiding every model.
const opaqueFetch = async (url) => {
  const target = String(url);
  if (target.includes("api/models.json")) return { ok: true, status: 200, json: async () => passCatalogPayload };
  if (target.endsWith("/key")) return { ok: true, status: 200, json: async () => ({ data: { label: "Claude Pass" } }) };
  // No usage window: coverage is unknown, so every catalog model stays.
  return { ok: true, status: 200, json: async () => ({}) };
};
const opaqueExtension = routerplus.createRouterPlusExtension({ fetch: opaqueFetch, env: {}, now: () => now });
let opaqueRegistered;
opaqueExtension({ registerProvider(id, config) { opaqueRegistered = config; }, registerCommand() {}, on() {} });
ctx = context({ allowNetwork: true, credential: { type: "api_key", key: "tm_vk_test" } });
models = await opaqueRegistered.refreshModels(ctx);
assert.deepEqual(models.map((model) => model.id), ["deepseek/deepseek-v4.1-flash-1214", "claude-opus-5"]);

// A broad catalog cached by an older build is trimmed on the next start,
// even while that cache is still fresh.
const broadCache = ["deepseek/deepseek-v4.1-flash-1214", "claude-opus-5"].map((id) => ({
  ...parsed[0],
  id,
  provider: "routerplus",
  api: "openai-completions",
  baseUrl: "https://api.routerplus.com/v1",
}));
ctx = context({
  allowNetwork: true,
  credential: { type: "api_key", key: "tm_vk_test" },
  stored: { models: broadCache, checkedAt: now - 1000 },
});
models = await passRegistered.refreshModels(ctx);
assert.deepEqual(models.map((model) => model.id), ["deepseek/deepseek-v4.1-flash-1214"]);
assert.equal(ctx.publications.length, 1, "the trimmed catalog is persisted");
assert.deepEqual(
  ctx.publications[0].persist.models.map((model) => model.id),
  ["deepseek/deepseek-v4.1-flash-1214"],
);
