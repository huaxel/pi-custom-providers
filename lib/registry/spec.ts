/**
 * One declarative description of a model provider.
 *
 * A spec states what a provider is (endpoint, credential source, catalog,
 * compatibility flags) and which optional behaviour it adds (discovery hook,
 * slash commands, usage bar, response hooks). `registerProviderSpec` turns a
 * spec into Pi registrations, so adding a provider is one file and the
 * behaviour that used to be copy-pasted per provider lives here once.
 */
import type {
  AfterProviderResponseEvent,
  AgentBeforeSettleEvent,
  BeforeProviderRequestEvent,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ProviderConfig,
  ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";

/** Chat model definition accepted by `pi.registerProvider`. */
export type ChatModelSpec = Extract<ProviderModelConfig, { reasoning: boolean }>;

/** Verified OpenAI-compatibility differences applied to every model of a spec. */
export type ProviderCompat = NonNullable<ChatModelSpec["compat"]>;

/**
 * A credential resolved at runtime (for example dl's sign-in file).
 * The runtime escapes the key before handing it to Pi.
 */
export interface DynamicCredential {
  apiKey: string;
  /** Origin override, e.g. a key file that names its own deployment. */
  baseUrl?: string;
  /** Display name derived from the credential (dl's plan). */
  name?: string;
}

export type ProviderCredential =
  /** Read the stored auth.json entry only; no apiKey config is emitted. */
  | { kind: "stored" }
  /** Emit `apiKey: "$VARIABLE"`; Pi still prefers a stored /login credential. */
  | { kind: "env"; variable: string }
  /** Emit a config value: literal, `$VAR`, or `!command`. Undefined skips registration. */
  | { kind: "config"; resolve(env: NodeJS.ProcessEnv): string | undefined }
  /** Resolve asynchronously; undefined skips registration (e.g. not signed in yet). */
  | { kind: "dynamic"; resolve(env: NodeJS.ProcessEnv): Promise<DynamicCredential | undefined> };

/** Slash command generated from a usage fetcher. */
export interface UsageCommandSpec {
  name: string;
  description: string;
  /** Render the fetched snapshot for the notification. */
  format(snapshot: unknown): string;
  /** Treat the snapshot as a failure notification. Defaults to a missing snapshot or an `error` field. */
  isError?(snapshot: unknown): boolean;
}

/**
 * Usage bar wiring. `provider` names the key in
 * `@juanbenjumea/pi-provider-usage-fetcher`'s `PROVIDER_FETCHERS` registry, which
 * is what the footer reads. A spec whose adapter is not in the installed
 * fetcher contributes its own `fetch` to that registry instead of patching a
 * file on disk.
 */
export interface ProviderUsageSpec {
  provider: string;
  aliases?: readonly string[];
  fetch?(options?: unknown): Promise<unknown>;
  command?: UsageCommandSpec;
  /** Observe provider response headers, e.g. rate-limit state. */
  onResponseHeaders?(headers: Record<string, string> | undefined, now: number): void;
}

export interface ProviderCommandSpec {
  name: string;
  description: string;
  handler(
    args: string,
    ctx: ExtensionCommandContext,
    runtime: ProviderRuntime,
  ): void | Promise<void>;
}

/** Shared state handed to hooks and commands of one registered provider. */
export interface ProviderRuntime {
  readonly env: NodeJS.ProcessEnv;
  readonly pi: ExtensionAPI;
  readonly spec: ProviderSpec;
  readonly credential: DynamicCredential | undefined;
  /** Merge the spec's compat defaults into a model definition. */
  model(definition: ChatModelSpec): ChatModelSpec;
  /** Build the Pi config from this spec, optionally replacing models/name/baseUrl. */
  buildConfig(overrides?: ProviderConfigOverrides): ProviderConfig;
  /** Register or replace this provider's Pi configuration (defaults to buildConfig()). */
  register(config?: ProviderConfig): void;
}

export interface ProviderConfigOverrides {
  models?: readonly ChatModelSpec[];
  name?: string;
  baseUrl?: string;
  /** Replace the resolved credential (dl reloads its key at runtime). */
  credential?: DynamicCredential;
}

export interface ProviderHooks {
  /** Runs after the first registration; stateful providers discover here. */
  init?(runtime: ProviderRuntime): void | Promise<void>;
  sessionStart?(ctx: ExtensionContext, runtime: ProviderRuntime): void | Promise<void>;
  afterProviderResponse?(
    event: AfterProviderResponseEvent,
    ctx: ExtensionContext,
    runtime: ProviderRuntime,
  ): void | Promise<void>;
  beforeProviderRequest?(
    event: BeforeProviderRequestEvent,
    ctx: ExtensionContext,
    runtime: ProviderRuntime,
  ): unknown;
  agentBeforeSettle?(
    event: AgentBeforeSettleEvent,
    ctx: ExtensionContext,
    runtime: ProviderRuntime,
  ): unknown;
}

export interface ProviderSpec {
  id: string;
  name: string | ((credential: DynamicCredential | undefined) => string);
  aliases?: readonly string[];
  baseUrl?: string | ((env: NodeJS.ProcessEnv, credential: DynamicCredential | undefined) => string);
  api?: ProviderConfig["api"];
  headers?: Record<string, string>;
  authHeader?: boolean;
  credential: ProviderCredential;
  oauth?: ProviderConfig["oauth"];
  streamSimple?: ProviderConfig["streamSimple"];
  /** Compat defaults merged into every model this spec registers. */
  compat?: ProviderCompat;
  /** Initial catalog, or the fallback used until discovery succeeds. */
  models?: readonly ChatModelSpec[];
  /** Pi's background refresh hook. Returned models are merged with `compat`. */
  refreshModels?(
    context: RefreshModelsContext,
    runtime: ProviderRuntime,
  ): Promise<ChatModelSpec[]>;
  commands?: readonly ProviderCommandSpec[];
  usage?: ProviderUsageSpec;
  hooks?: ProviderHooks;
  /** Skip registration when this returns false. */
  enabled?(env: NodeJS.ProcessEnv): boolean;
}

export function defineProvider(spec: ProviderSpec): ProviderSpec {
  return spec;
}

/**
 * Pi treats `apiKey` as config syntax: a leading `!` runs a shell command and
 * `$NAME` interpolates an environment variable. A credential resolved at
 * runtime is always a literal, so escape both forms before handing it to Pi.
 */
export function escapeLiteralApiKey(key: string): string {
  // Replacement strings treat `$$` as one literal dollar; use a function to emit two.
  const escapedDollars = key.replace(/\$/g, () => "$$");
  return escapedDollars.startsWith("!") ? `$!${escapedDollars.slice(1)}` : escapedDollars;
}

/** Default error test for usage command snapshots. */
export function isUsageError(snapshot: unknown): boolean {
  if (snapshot === null || snapshot === undefined) return true;
  if (typeof snapshot !== "object") return false;
  return Boolean((snapshot as { error?: unknown }).error);
}
