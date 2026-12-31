/**
 * Fireworks (Nexus) provider for Pi.
 *
 * Pi already ships the Fireworks provider with its catalog, base URL and API.
 * Nexus keeps the account's API key in the OS keychain and prints it with
 * `nexus key export`; overriding only `apiKey` keeps the built-in models and
 * resolves the key per request instead of copying the secret into auth.json or
 * models.json.
 *
 * The key is a 7-day SSO key. `nexus key export` only reads the stored key, so
 * it never renews itself: once the key lapses, every request fails with 401
 * until `nexus login` mints a new one. `nexus status` shows that expiry, but
 * nobody reads it daily, so the session-start notice below says it when the
 * lapse is close enough to act on.
 *
 * `--stored-only` is what Nexus's own harness integrations run
 * (`keyExportArgv`): it keeps a keychain read from repairing its Node
 * dependencies with `npm install` inside Pi's request path. We invoke the
 * lean `nexus-key-export.mjs` entry point directly with Pi's Node: the full
 * `nexus` launcher loads the whole CLI and runs its update check, which can
 * take longer than Pi's 10-second shell-command timeout and fail the request.
 * Older Nexus installs without the lean exporter fall back to the launcher.
 *
 * Registration is skipped when the Nexus launcher is not installed, so hosts
 * without Nexus keep Pi's built-in FIREWORKS_API_KEY environment auth.
 *
 * Pi's bundled Fireworks catalog is the public listing, which offers every
 * preemptible `-spot` router. A Nexus account has no spot entitlement, so those
 * ids answer 403. `refreshModels` therefore keeps only the ids Nexus itself
 * offers this account, read from `nexus model list --json` (the same
 * account-scoped catalog Nexus writes into OpenCode and Claude). The stored
 * models pass through untouched, so per-model reasoning, cost and context stay
 * as Pi ships them; the filter only removes rows.
 */
import { execFileSync } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const FIREWORKS_PROVIDER = "fireworks";

/** Warn this long before the stored key lapses. */
export const EXPIRY_WARNING_MS = 48 * 60 * 60 * 1000;

const HOUR_MS = 60 * 60 * 1000;

export function nexusLauncher(home: string = os.homedir()): string | undefined {
  const launcher = path.join(home, ".local", "bin", "nexus");
  try {
    accessSync(launcher, constants.X_OK);
    return launcher;
  } catch {
    return undefined;
  }
}

const KEY_EXPORT_RELATIVE = path.join(
  ".nexus",
  "cli",
  "packages",
  "setup-cli",
  "bin",
  "nexus-key-export.mjs",
);

/** The lean Nexus key exporter, or undefined on installs that only have the full CLI. */
export function nexusKeyExporter(home: string = os.homedir()): string | undefined {
  const exporter = path.join(home, KEY_EXPORT_RELATIVE);
  try {
    accessSync(exporter, constants.R_OK);
    return exporter;
  } catch {
    return undefined;
  }
}

/** Quote one shell argument for the `/bin/sh` Pi runs `!command` auth through. */
function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Variables that load code into Node or its shared libraries before the key
 * is read. Nexus's own harness helpers clear the same set; a project's or
 * wrapper's environment must not be able to intercept the key export.
 */
const UNSET_CODE_LOADING_ENV =
  "unset NODE_OPTIONS NODE_PATH LD_PRELOAD LD_LIBRARY_PATH LD_AUDIT " +
  "DYLD_INSERT_LIBRARIES DYLD_LIBRARY_PATH DYLD_FRAMEWORK_PATH " +
  "BASH_ENV ENV OPENSSL_CONF OPENSSL_MODULES OPENSSL_ENGINES;";

export function nexusKeyCommand(home: string = os.homedir()): string | undefined {
  const launcher = nexusLauncher(home);
  if (!launcher) return undefined;
  const exporter = nexusKeyExporter(home);
  if (exporter) {
    return `!${UNSET_CODE_LOADING_ENV} ${shellQuote(process.execPath)} ${shellQuote(exporter)} --home ${shellQuote(home)} key export --stored-only`;
  }
  // Older Nexus installs have no lean exporter; skip the CLI's network update
  // check so the launcher stays closer to Pi's 10-second command timeout.
  return `!${UNSET_CODE_LOADING_ENV} NEXUS_NO_UPDATE_CHECK=1 ${shellQuote(launcher)} key export --stored-only`;
}

/**
 * The ids a Nexus catalog offers, by full id and by short id.
 *
 * Preemptible rows are dropped. `nexus model list --json` carries `-spot` rows
 * that the CLI's own text list hides and the account cannot call, so keeping
 * them would only put 403s back into the picker.
 */
export function catalogIds(catalog: unknown): Set<string> | undefined {
  const models = (catalog as { models?: unknown })?.models;
  if (!Array.isArray(models)) return undefined;
  const ids = new Set<string>();
  for (const row of models) {
    if (typeof row !== "object" || row === null) continue;
    const { id, shortId, serverlessMode, pricing } = row as {
      id?: unknown;
      shortId?: unknown;
      serverlessMode?: unknown;
      pricing?: { tier?: unknown } | null;
    };
    const tier = typeof serverlessMode === "string" ? serverlessMode : (pricing?.tier as string | undefined);
    if (tier === "spot" || tier === "flex-spot") continue;
    if (typeof id === "string" && id) ids.add(id);
    if (typeof shortId === "string" && shortId) ids.add(shortId);
  }
  return ids.size > 0 ? ids : undefined;
}

let catalogCache: Set<string> | undefined | null = null;

/** Clears the memoized catalog. Tests call this between fixtures. */
export function resetCatalogCache(): void {
  catalogCache = null;
}

/**
 * The account's catalog from the Nexus CLI, or undefined when it cannot be
 * read. Memoized: Pi asks for a refresh several times per run, and the CLI
 * costs a process each time. `null` means "tried, unavailable".
 */
export function nexusCatalogIds(
  home: string = os.homedir(),
  run: (launcher: string) => string = (launcher) =>
    execFileSync(launcher, ["model", "list", "--json"], {
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "ignore"],
    }),
): Set<string> | undefined {
  if (catalogCache !== null) return catalogCache ?? undefined;
  const launcher = nexusLauncher(home);
  if (!launcher) {
    catalogCache = null;
    return undefined;
  }
  try {
    catalogCache = catalogIds(JSON.parse(run(launcher))) ?? null;
  } catch {
    catalogCache = null;
  }
  return catalogCache ?? undefined;
}

/**
 * Fireworks rows from Pi's persisted model catalog (`models-store.json`).
 *
 * Pi exposes that catalog to `refreshModels`, which runs only after its own
 * startup catalog refresh; until then the provider lists the full public
 * resource ids. Reading the stored rows at registration lets the extension
 * register the short ids immediately, so a pool that names them does not see
 * the model as missing for the first seconds of a session.
 */
export function loadStoredFireworksModels(agentDir: string = defaultAgentDir()): Array<Record<string, unknown>> | undefined {
  try {
    const raw = readFileSync(path.join(agentDir, "models-store.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    const models = (parsed as { fireworks?: { models?: unknown } } | null)?.fireworks?.models;
    if (!Array.isArray(models)) return undefined;
    const rows = models.filter(
      (row): row is Record<string, unknown> =>
        typeof row === "object" && row !== null && typeof (row as { id?: unknown }).id === "string",
    );
    return rows.length > 0 ? rows : undefined;
  } catch {
    return undefined;
  }
}

function defaultAgentDir(): string {
  const override = process.env.PI_CODING_AGENT_DIR?.trim();
  if (override) return override.startsWith("~") ? path.join(os.homedir(), override.slice(1)) : override;
  return path.join(os.homedir(), ".pi", "agent");
}

/** Drops stored models the account cannot call, keeping every other field as Pi shipped it. */
export function keepOfferedModels<T extends { id: string }>(stored: readonly T[], offered: Set<string>): T[] {
  return stored.filter((model) => offered.has(model.id) || offered.has(model.id.split("/").at(-1) ?? ""));
}

/**
 * Short model reference for the picker and for Nexus/Fireworks requests.
 *
 * Public resource ids (`accounts/fireworks/models/<name>` and
 * `accounts/fireworks/routers/<name>`) collapse to `<name>`, the same spelling
 * Nexus's own harnesses send to the inference gateway. Deployments and other
 * resource ids keep their full path. A Claude Code `[1m]` suffix is preserved.
 */
export function shortModelId(id: string): string {
  const match = /^accounts\/fireworks\/(?:models|routers)\/([^/]+?)(\[1m\])?$/i.exec(id);
  return match ? `${match[1]}${match[2] ?? ""}` : id;
}

/** Rename stored models to short ids for display, dropping any collision. */
export function shortPickerModels<T extends { id: string }>(models: readonly T[]): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const model of models) {
    const id = shortModelId(model.id);
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(id === model.id ? model : { ...model, id });
  }
  return result;
}

/**
 * `expiresAt` of the key Nexus minted on this machine, from its own state file.
 * Undefined when Nexus never wrote one, or when the file is unreadable or
 * shaped differently than expected.
 */
export function readKeyExpiry(home: string = os.homedir()): Date | undefined {
  try {
    const raw = readFileSync(path.join(home, ".nexus", "minted-key.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const expiresAt = (parsed as { expiresAt?: unknown }).expiresAt;
    if (typeof expiresAt !== "string") return undefined;
    const at = new Date(expiresAt);
    return Number.isNaN(at.getTime()) ? undefined : at;
  } catch {
    return undefined;
  }
}

/** The notice to show, or undefined when the key is missing, far from expiry, or unknown. */
export function expiryWarning(expiresAt: Date | undefined, now: number = Date.now()): string | undefined {
  if (!expiresAt) return undefined;
  const remaining = expiresAt.getTime() - now;
  if (remaining <= 0) {
    return "Fireworks key has expired. Run `nexus login` to mint a new one, then restart Pi.";
  }
  if (remaining > EXPIRY_WARNING_MS) return undefined;
  const hours = Math.max(1, Math.round(remaining / HOUR_MS));
  return `Fireworks key expires in ${hours}h. Run \`nexus login\` to renew it.`;
}
