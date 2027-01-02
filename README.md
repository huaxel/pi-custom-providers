# @juanbenjumea/pi-custom-providers

Custom model providers for [Pi](https://pi.dev): Fireworks (Nexus), Tarka, RouterPlus, OpenDesign, Directionally Local (`dl`), plus built-in gateway relays (LiteLLM, CLIProxyAPI, any OpenAI-compatible endpoint), Command Code, Openference, Synthetic, Umans, Cline, and ClinePass. Each provider is one `ProviderSpec` registered by a shared runtime, with usage adapters from `@juanbenjumea/pi-provider-usage-fetcher` and a `/provider-doctor` probe command.

## Install

From GitHub:

```bash
pi install git:github.com/huaxel/pi-custom-providers
```

Or try it for one invocation without changing settings:

```bash
pi -e git:github.com/huaxel/pi-custom-providers
```

To pin a tag or commit, append `@v0.1.0` or `@<sha>` to the source.

## Providers

### Fireworks (Nexus)

Uses the API key stored by the Nexus CLI in the OS keychain and filters Pi's built-in Fireworks catalog to the models the account can actually call (preemptible `-spot` routers are dropped). Public resource ids are shown and sent as short Nexus slugs (for example `deepseek-v4p1-flash` instead of `accounts/fireworks/models/deepseek-v4p1-flash`). Requires the `nexus` launcher at `~/.local/bin/nexus`; without it the extension leaves Pi's built-in `FIREWORKS_API_KEY` setup alone. It reads the key through Nexus's lean `nexus-key-export.mjs` helper when present, avoiding the full CLI's startup and update check inside Pi's 10-second key-lookup timeout.

The key is a 7-day SSO key. A session-start warning appears when it is within 48 hours of expiry; run `nexus login` to renew.

### Tarka

Registers the Tarka OpenAI-compatible endpoint (`https://tarka.rest/v1`) and its tool-capable chat catalog. Store the dedicated inference key in Pi's `auth.json` under `tarka` (for example `tarka keys create --label pi-extension --scope inference`).

- Adds bounded retries for transient 429/5xx responses, honoring `Retry-After`.
- Uses a seat key (`TARKA_PLAN_KEY` or the `tarka-seat` entry in `auth.json`) for `deepseek-v4.1-flash` when present, never falling back to pay-as-you-go for that model.
- Normalizes replayed assistant reasoning to `reasoning_content`.

### RouterPlus

Registers `https://api.routerplus.com/v1` as `routerplus`. Authenticate with `ROUTERPLUS_API_KEY` (or `/login routerplus`). The catalog comes from RouterPlus's public model metadata and `GET /v1/models`; a fallback model is registered immediately and discovery refreshes in the background.

Optional environment variables:

- `ROUTERPLUS_BASE_URL`: override the endpoint.

Pass keys advertise only what they can call. The public catalog lists every model RouterPlus routes, but a Pass key (a `tm_vk_…` virtual key, `GET /v1/key` label containing "Pass") pays for a subset: any other model is admitted and then refused with `429 insufficient_quota`. When the key is a Pass, the discovered catalog is trimmed to the models `GET /v1/usage` shows billed to a pass, so `/model` stops offering uncallable entries. Coverage comes from that usage window, so a pass with no recent activity keeps the full catalog rather than guessing.

Commands: `/routerplus-usage` shows balance, pass usage, and rate limits. The dynamic footer gets a RouterPlus usage bar when installed.

### OpenDesign

Registers `https://amr-link.open-design.ai/v1` as `opendesign` with live catalog discovery from `GET /v1/models`, a last-good snapshot cache, and the generated catalog as an offline fallback. Authenticate with `/login opendesign` (validates the pasted key) or `OPENDESIGN_API_KEY`.

Environment variables:

- `OPENDESIGN_API_KEY`: API key for inference and discovery.
- `OPENDESIGN_MODEL`: pin one model id instead of registering the catalog.
- `OPENDESIGN_BASE_URL`: override the router base URL.
- `OPENDESIGN_MODELS_CACHE`: override the catalog snapshot path.
- `OPENDESIGN_CATALOG_TIMEOUT_MS`: discovery timeout, 500-30000 ms (default 5000).
- `OPENDESIGN_DISABLE`: set to `1` to skip registration.
- `OPENDESIGN_VISION_MODELS`: comma- or space-separated ids to treat as image-capable.

Commands: `/opendesign-refresh` reloads the catalog; `/opendesign-usage` shows the 5h and 7d quota windows (needs a dashboard cookie from `quota-sessions.json` or `OPENDESIGN_SESSION_COOKIE`).

### Directionally Local (`dl`)

Registers the models the `dl` plan key may call under `dl/<model id>`. Reads the key saved by `dl login` at `${XDG_CONFIG_HOME:-~/.config}/directionallylocal/dl-key.json`, or `DL_API_KEY` and optional `DL_BASE_URL`.

When another provider returns 402 or 429, the extension can switch the session to `dl`'s default model and continue the turn once, unless `dl`'s weekly budget is exhausted.

Commands: `/dl-relogin` reloads the key after `dl login`; `/dl-usage` shows the remaining weekly budget.

### Cheaper Inference and FreeAI

These text and tool-calling routes are disabled by default. Set both variables for the route you want before starting Pi. A provider key alone does not enable it. Pi may prefer a credential already stored under the same provider id.

| Enable | API key variable | Select in Pi |
|---|---|---|
| `PI_ENABLE_CHEAPER_INFERENCE=1` | `CHEAPER_INFERENCE_API_KEY` | `/model cheaper-inference/devstral-2-123b` |
| `PI_ENABLE_FREEAI=1` | `FREEAI_API_KEY` | `/model freeai/auto/coding:free` |

- Cheaper Inference is paid. The adapter requests [model lock](https://www.cheaperinference.com/api-reference) for Devstral. Pi estimates costs from a [catalog snapshot](https://api.cheaperinference.com/public/models/devstral-2-123b). Actual charges can vary.
- [FreeAI Auto Coding](https://www.freeai.com/docs) routes requests to available models. The spec sets a default output budget of 8,192 tokens. A backend may return less, and streaming usage can be missing. [Some upstream providers may train on inputs](https://www.freeai.com/privacy).

Neither spec refreshes its catalog in the background. Once enabled, the models participate in Pi's normal model selection, including automatic selection. Check the active model before sending prompts, source code or tool output. The existing `dl` fallback can still apply on 402/429. Running `/provider-doctor` probes configured endpoints, and `--deep` sends a completion that may incur charges.

### Command Code (`command-code`)

Registers Command Code with live discovery from `GET https://api.commandcode.ai/provider/v1/models` and pins each model to the route it supports: Claude on Anthropic Messages, GPT on OpenAI Responses, everything else on OpenAI Chat Completions (with `supportsDeveloperRole: false` and `max_tokens`). Authenticate with `/login command-code`, `CMD_API_KEY`, or `COMMAND_CODE_API_KEY`. `CMD_ZDR=1` adds the zero-data-retention header; `CMD_MODELS_URL` overrides discovery. The usage bar comes from the shared fetcher's `commandcode` adapter.

### Openference (`openference`)

Registers `https://api.openference.com/v1` with discovery from `GET /v1/models` (context length, max output, reasoning efforts; no prices are published, so models report $0). Authenticate with `/login openference` or `OPENFERENCE_API_KEY`. Usage comes from the fetcher's `openference` adapter.

### Synthetic (`synthetic`)

Registers `https://api.synthetic.new/openai/v1` with discovery from `GET /openai/v1/models` (modalities, limits, per-million prices). Authenticate with `/login synthetic` or `SYNTHETIC_API_KEY`. Usage comes from the fetcher's `synthetic` adapter.

### Umans (`umans`)

Registers the Umans Code gateway (`https://api.code.umans.ai`, override with `UMANS_BASE_URL`) over the Anthropic Messages API. Discovery reads the public `GET /v1/models/info` catalog (limits, vision support including `via-handoff`, reasoning effort levels) and maps them onto Pi's `thinkingLevelMap` and adaptive-thinking compat (`forceAdaptiveThinking`, `allowEmptySignature`); a static catalog from the public model list keeps the provider usable when discovery is unreachable. Authenticate with `/login umans` or `UMANS_API_KEY`. `UMANS_BUDGET_THINKING=1` opts out of adaptive thinking; `UMANS_DISABLE=1` skips registration. Usage comes from the fetcher's `umans` adapter.

### Cline and ClinePass (`cline`, `cline-pass`)

Both use `https://api.cline.bot/api/v1` with WorkOS device-code OAuth: `/login cline` or `/login cline-pass` opens the WorkOS device flow, registers the tokens with Cline, and refreshes them automatically (`Authorization: Bearer workos:…`, `X-CLIENT-TYPE: pi`). Catalogs come from `GET /api/v1/ai/cline/recommended-models` (`recommended` + `free`) merged with models.dev enrichment (active OpenRouter tool models plus Vercel `zai/*`, cached under the user cache dir for 3 hours) for `cline`, and from `clinePass` merged over a bundled fallback catalog for `cline-pass`. `CLINE_API_KEY` works as an environment fallback. Claude models, and Qwen models with advertised cache pricing, get Anthropic-style prompt-cache compatibility; a `before_provider_request` hook moves Pi's cache markers onto one breakpoint Cline accepts. `/login cline` lets you pick personal or an organization (with credit balances); `/cline-org` switches the active account later. The `cline-pass` usage bar comes from the fetcher's `cline-pass` adapter.

### Gateway relays

Self-hosted OpenAI-compatible gateways register only when their base URL is configured, and discover models from the gateway itself:

| Provider id | Environment | Discovery |
|---|---|---|
| `litellm` | `LITELLM_BASE_URL`, `LITELLM_API_KEY` | `GET /model/info` (limits and prices), falling back to `GET /models` |
| `cliproxyapi` | `CLIPROXYAPI_BASE_URL`, `CLIPROXYAPI_API_KEY` | `GET /models` merged with token limits from `GET /v1beta/models` |
| `openai-compatible` | `OPENAI_COMPATIBLE_BASE_URL`, `OPENAI_COMPATIBLE_API_KEY`, optional `OPENAI_COMPATIBLE_NAME` | `GET /models` |

LiteLLM's usage bar reads the key budget from `GET {proxy}/key/info` (`spend` / `max_budget` / `budget_duration` / `budget_reset_at`) through the fetcher's `litellm` adapter.

`openai-compatible` covers NewAPI, OneAPI, Ollama, vLLM, llama.cpp, and plain reverse proxies. Discovered models stay conservative (text-only, no reasoning, zero cost) unless the gateway reports otherwise.

## Provider doctor

`/provider-doctor` probes registered providers without spending tokens: credential status, chat catalog size, compatibility flags, and a `GET {baseUrl}/models` reachability check with the resolved key. It never calls a chat completion.

```bash
/provider-doctor                 # providers with configured credentials
/provider-doctor opendesign      # focus by id or alias
/provider-doctor --all           # every registered provider
/provider-doctor --usage         # also call each provider's usage adapter
/provider-doctor --deep          # also send a tiny completion (maxTokens 16) through Pi
/provider-doctor --refresh       # also run the provider's catalog refreshModels hook
/provider-doctor --json          # machine-readable report for scripts
```

`--refresh` exercises the registered `refreshModels` hook with network access forced and reports how many models came back (or the error). `--deep` is the only probe that spends tokens: it asks the first chat model to reply `OK` through `modelRegistry.complete` and reports the reply or the provider error with latency. The default probe never calls a chat completion.

Each row reports auth (`ok (environment)`, `not configured`, `error: …`), catalog, endpoint (`ok (42ms, 12 listed)`, `HTTP 401 (18ms)`, `unreachable: …`), and the first chat model's compat summary (`reasoning, maxTokens=max_tokens, no-developer-role`).

## Usage bars

Usage adapters are not implemented in this package. Each provider spec names its adapter in `@juanbenjumea/pi-provider-usage-fetcher`'s `PROVIDER_FETCHERS` registry (and any aliases in `PROVIDER_MAP`), which is the same registry `@juanbenjumea/pi-dynamic-footer` reads. RouterPlus and OpenDesign already ship there, so the footer gets their bars without runtime patching; `/routerplus-usage` and `/opendesign-usage` are generated from the same specs.

## Adding a provider

Providers are declared as `ProviderSpec`s in `providers/` and registered by one runtime (`lib/registry/`). A spec states the endpoint, credential source, catalog/compat, and optional discovery hook, commands, usage adapter, and response hooks. Registration handles `pi.registerProvider`, hooks, slash commands, credential escaping, and the usage registry wiring.

```ts
// providers/example.ts
export function createExampleSpec(): ProviderSpec {
  return defineProvider({
    id: "example",
    name: "Example",
    baseUrl: "https://api.example/v1",
    api: "openai-completions",
    credential: { kind: "env", variable: "EXAMPLE_API_KEY" },
    compat: { supportsDeveloperRole: false, maxTokensField: "max_tokens" },
    models: [/* fallback catalog */],
    refreshModels: async (context) => {/* discovery */},
    usage: { provider: "example", aliases: ["example-ai"] },
  });
}
```

Add the spec to `providerSpecs()` in `providers/index.ts`. No extension plumbing is needed.

## Development

```bash
npm ci
npm run typecheck
npm test
```

Refresh the generated OpenDesign fallback catalog:

```bash
npm run refresh-models
```
