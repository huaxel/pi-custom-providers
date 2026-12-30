/**
 * Provider doctor: probe a registered provider without spending tokens.
 *
 * Each probe answers one question a provider misconfiguration actually fails
 * on: is there a credential, does the endpoint answer `/models` with that
 * credential, what does the catalog claim about compatibility, and does the
 * usage adapter (when asked) return a snapshot. The result is one line per
 * provider, so a broken provider is visible next to a healthy one.
 */
export interface DoctorModel {
  id: string;
  reasoning?: boolean;
  compat?: Record<string, unknown>;
  baseUrl?: string;
}

export interface DoctorResolvedAuth {
  ok: boolean;
  apiKey?: string;
  headers?: Record<string, string>;
  baseUrl?: string;
  error?: string;
}

export interface DoctorCompletion {
  ok: boolean;
  detail: string;
  latencyMs?: number;
}

export interface DoctorRefresh {
  count: number;
}

export interface DoctorTarget {
  id: string;
  name: string;
  auth: { configured: boolean; source?: string; label?: string };
  models: readonly DoctorModel[];
  resolveAuth(modelId: string): Promise<DoctorResolvedAuth>;
  usageAdapter?: string;
  /** Optional real completion probe, used only with `deep`. */
  complete?(modelId: string): Promise<DoctorCompletion>;
  /** Optional catalog refresh probe, used only with `refresh`. */
  refresh?(): Promise<DoctorRefresh>;
}

export interface DoctorOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  checkUsage?: boolean;
  deep?: boolean;
  refresh?: boolean;
  usageFetchers?: Record<string, (options?: unknown) => Promise<unknown>>;
}

export interface DoctorResult {
  id: string;
  name: string;
  auth: string;
  catalog: string;
  endpoint: string;
  compat: string;
  usage?: string;
  completion?: string;
  refresh?: string;
}

function compatSummary(model: DoctorModel | undefined): string {
  if (!model) return "no chat models";
  const parts = [model.reasoning ? "reasoning" : "no-reasoning"];
  const compat = model.compat ?? {};
  if (compat.maxTokensField !== undefined) parts.push(`maxTokens=${compat.maxTokensField}`);
  if (compat.supportsDeveloperRole === false) parts.push("no-developer-role");
  if (compat.supportsReasoningEffort === true) parts.push("reasoning-effort");
  if (compat.supportsUsageInStreaming === true) parts.push("stream-usage");
  if (compat.supportsStore === false) parts.push("no-store");
  return parts.join(", ");
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Probe one provider. Never throws. */
export async function probeProvider(
  target: DoctorTarget,
  options: DoctorOptions = {},
): Promise<DoctorResult> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const fetchImpl = options.fetch ?? fetch;
  const model = target.models[0];
  const catalog = `${target.models.length} chat model${target.models.length === 1 ? "" : "s"}`;
  const compat = compatSummary(model);

  let auth = target.auth.configured
    ? `ok${target.auth.source ? ` (${target.auth.source})` : ""}`
    : "not configured";
  let endpoint = "skipped (no auth)";
  let resolved: DoctorResolvedAuth | undefined;

  if (target.auth.configured && model) {
    try {
      resolved = await withTimeout(target.resolveAuth(model.id), timeoutMs, "auth resolution");
    } catch (error) {
      resolved = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (!resolved.ok) {
      auth = `error: ${resolved.error ?? "unresolved"}`;
      endpoint = "skipped (auth unresolved)";
    }
  }

  if (resolved?.ok && model) {
    const baseUrl = (resolved.baseUrl ?? model.baseUrl ?? "").replace(/\/+$/, "");
    if (!baseUrl) {
      endpoint = "skipped (no baseUrl)";
    } else {
      const headers: Record<string, string> = {
        accept: "application/json",
        ...(resolved.headers ?? {}),
        ...(resolved.apiKey ? { authorization: `Bearer ${resolved.apiKey}` } : {}),
      };
      const startedAt = Date.now();
      try {
        const response = await withTimeout(
          fetchImpl(`${baseUrl}/models`, {
            headers,
            signal: AbortSignal.timeout(timeoutMs),
          }),
          timeoutMs,
          "GET /models",
        );
        const latency = Date.now() - startedAt;
        if (response.ok) {
          const payload = (await response.json().catch(() => undefined)) as
            | { data?: unknown[] }
            | undefined;
          const listed = Array.isArray(payload?.data) ? payload.data.length : undefined;
          endpoint = listed === undefined
            ? `ok (${latency}ms)`
            : `ok (${latency}ms, ${listed} listed)`;
        } else {
          endpoint = `HTTP ${response.status} (${latency}ms)`;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        endpoint = `unreachable: ${message}`;
      }
    }
  }

  const result: DoctorResult = {
    id: target.id,
    name: target.name,
    auth,
    catalog,
    endpoint,
    compat,
  };

  if (options.checkUsage && target.usageAdapter) {
    const fetcher = options.usageFetchers?.[target.usageAdapter];
    if (!fetcher) {
      result.usage = `no adapter for ${target.usageAdapter}`;
    } else {
      try {
        const snapshot = (await withTimeout(fetcher(), timeoutMs, "usage")) as
          | { windows?: unknown[]; error?: string }
          | undefined;
        if (snapshot?.error) result.usage = `error: ${snapshot.error}`;
        else {
          const windows = Array.isArray(snapshot?.windows) ? snapshot.windows.length : 0;
          result.usage = `ok (${windows} window${windows === 1 ? "" : "s"})`;
        }
      } catch (error) {
        result.usage = `error: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
  } else if (options.checkUsage && !target.usageAdapter) {
    result.usage = "no adapter";
  }

  if (options.deep) {
    if (!resolved?.ok || !model) {
      result.completion = "skipped (no auth)";
    } else if (!target.complete) {
      result.completion = "skipped (not supported)";
    } else {
      try {
        const completion = await withTimeout(target.complete(model.id), timeoutMs, "completion");
        result.completion = completion.ok
          ? `ok: ${completion.detail}${completion.latencyMs !== undefined ? ` (${completion.latencyMs}ms)` : ""}`
          : `error: ${completion.detail}`;
      } catch (error) {
        result.completion = `error: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
  }

  if (options.refresh) {
    if (!target.refresh) {
      result.refresh = "skipped (not supported)";
    } else {
      try {
        const refreshed = await withTimeout(target.refresh(), timeoutMs, "refresh");
        result.refresh = `${refreshed.count} model${refreshed.count === 1 ? "" : "s"}`;
      } catch (error) {
        result.refresh = `error: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
  }

  return result;
}

/** Render the matrix as aligned lines. */
export function formatDoctorReport(results: readonly DoctorResult[]): string {
  if (results.length === 0) return "provider-doctor: no providers matched.";
  const columns = [
    "provider",
    "auth",
    "catalog",
    "endpoint",
    "compat",
    ...(results.some((result) => result.usage !== undefined) ? ["usage"] : []),
    ...(results.some((result) => result.completion !== undefined) ? ["completion"] : []),
    ...(results.some((result) => result.refresh !== undefined) ? ["refresh"] : []),
  ] as const;
  const rows = results.map((result) => [
    result.id,
    result.auth,
    result.catalog,
    result.endpoint,
    result.compat,
    ...(result.usage !== undefined ? [result.usage] : []),
    ...(result.completion !== undefined ? [result.completion] : []),
    ...(result.refresh !== undefined ? [result.refresh] : []),
  ]);
  const widths = columns.map((column, index) =>
    Math.max(column.length, ...rows.map((row) => (row[index] ?? "").length)),
  );
  const line = (cells: readonly string[]) =>
    cells.map((cell, index) => cell.padEnd(widths[index] ?? cell.length)).join("  ").trimEnd();
  return [line(columns), ...rows.map(line)].join("\n");
}

/** Machine-readable report for scripts and tests. */
export function formatDoctorJson(results: readonly DoctorResult[]): string {
  return JSON.stringify(
    {
      providers: results.map((result) => ({
        id: result.id,
        name: result.name,
        auth: result.auth,
        catalog: result.catalog,
        endpoint: result.endpoint,
        compat: result.compat,
        ...(result.usage !== undefined ? { usage: result.usage } : {}),
        ...(result.completion !== undefined ? { completion: result.completion } : {}),
        ...(result.refresh !== undefined ? { refresh: result.refresh } : {}),
      })),
    },
    null,
    2,
  );
}

/** Parse `/provider-doctor` arguments: provider filters and flags. */
export function parseDoctorArgs(args: string): {
  filters: string[];
  all: boolean;
  checkUsage: boolean;
  deep: boolean;
  refresh: boolean;
  json: boolean;
} {
  const filters: string[] = [];
  let all = false;
  let checkUsage = false;
  let deep = false;
  let refresh = false;
  let json = false;
  for (const token of args.trim().split(/\s+/).filter(Boolean)) {
    if (token === "--all") all = true;
    else if (token === "--usage") checkUsage = true;
    else if (token === "--deep") deep = true;
    else if (token === "--refresh") refresh = true;
    else if (token === "--json") json = true;
    else filters.push(token.toLowerCase());
  }
  return { filters, all, checkUsage, deep, refresh, json };
}
