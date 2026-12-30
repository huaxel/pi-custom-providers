/**
 * Cline account selection: list the personal account and organizations with
 * balances, switch the active account, and expose `/cline-org`.
 * Verified against @maxpaulus/pi-cline.
 */
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";

import { CLINE_API_BASE_URL, clineHeaders, getClineApiKey } from "./cline-auth.ts";

const PERSONAL_ACCOUNT_ID = "__personal__";

export interface ClineAccountOrganization {
  active?: boolean;
  memberId?: string;
  name?: string;
  organizationId?: string;
  roles?: string[];
}

export interface ClineAccountUser {
  email?: string;
  id?: string;
  organizations?: ClineAccountOrganization[];
}

export interface ClineAccountDeps {
  fetch?: typeof fetch;
}

interface ClineAccountBalance {
  balance?: number;
}

export interface ClineAccountChoice {
  id: string;
  label: string;
  organization: ClineAccountOrganization | null;
}

function clineUrl(path: string): string {
  return new URL(path, CLINE_API_BASE_URL).toString();
}

async function readError(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  if (!text) return `${response.status} ${response.statusText}`;
  try {
    const json = JSON.parse(text) as { error?: string; error_description?: string; message?: string };
    return json.error_description ?? json.message ?? json.error ?? text;
  } catch {
    return text;
  }
}

async function readJson<T>(response: Response): Promise<T> {
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text.trim() ? (JSON.parse(text) as unknown) : undefined;
  } catch {
    if (!response.ok) throw new Error(text || response.statusText);
    throw new Error("Cline account response was not valid JSON");
  }
  if (!response.ok) {
    if (typeof parsed === "object" && parsed !== null) {
      const json = parsed as { error?: string; error_description?: string; message?: string };
      throw new Error(json.error_description ?? json.message ?? json.error ?? text);
    }
    throw new Error(text || `${response.status} ${response.statusText}`);
  }
  if (typeof parsed === "object" && parsed !== null && "success" in parsed) {
    const envelope = parsed as { success?: boolean; error?: string; data?: T };
    if (envelope.success === false) throw new Error(envelope.error ?? "Cline account request failed");
    return envelope.data as T;
  }
  return parsed as T;
}

export async function fetchClineMe(token: string, deps: ClineAccountDeps = {}): Promise<ClineAccountUser> {
  const fetchImpl = deps.fetch ?? fetch;
  const response = await fetchImpl(clineUrl("/api/v1/users/me"), {
    headers: { Authorization: `Bearer ${token}`, ...clineHeaders() },
  });
  return readJson<ClineAccountUser>(response);
}

export async function switchClineOrganization(
  token: string,
  organizationId: string | null,
  deps: ClineAccountDeps = {},
): Promise<void> {
  const fetchImpl = deps.fetch ?? fetch;
  const response = await fetchImpl(clineUrl("/api/v1/users/active-account"), {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, ...clineHeaders() },
    body: JSON.stringify({ organizationId }),
  });
  if (!response.ok) throw new Error(`Cline organization switch failed: ${await readError(response)}`);
}

export function formatCreditBalance(value: number | undefined): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return `$${(value / 1_000_000).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

async function fetchBalance(
  token: string,
  path: string,
  deps: ClineAccountDeps,
): Promise<number | undefined> {
  const fetchImpl = deps.fetch ?? fetch;
  const response = await fetchImpl(clineUrl(path), {
    headers: { Authorization: `Bearer ${token}`, ...clineHeaders() },
  });
  return (await readJson<ClineAccountBalance>(response)).balance;
}

async function fetchBalanceText(
  fetchBalanceFn: () => Promise<number | undefined>,
): Promise<string | undefined> {
  try {
    return formatCreditBalance(await fetchBalanceFn());
  } catch {
    return undefined;
  }
}

function formatOrganizationLabel(
  organization: ClineAccountOrganization,
  balanceText?: string,
): string | undefined {
  const organizationId = organization.organizationId?.trim();
  if (!organizationId) return undefined;
  const name = organization.name?.trim() || organizationId;
  const roleText = organization.roles?.length ? ` (${organization.roles.join(", ")})` : "";
  const balance = balanceText ? ` — ${balanceText}` : "";
  return `${organization.active ? "✓" : " "} ${name}${roleText}${balance} — ${organizationId}`;
}

function personalAccountLabel(active: boolean, balanceText?: string): string {
  const balance = balanceText ? ` — ${balanceText}` : "";
  return `${active ? "✓" : " "} Personal account${balance}`;
}

export async function loadClineAccountChoices(
  token: string,
  deps: ClineAccountDeps = {},
): Promise<ClineAccountChoice[]> {
  const me = await fetchClineMe(token, deps);
  const organizations = me.organizations ?? [];
  const activeOrganization = organizations.find((organization) => organization.active) ?? null;
  const userId = me.id?.trim();
  const [personalBalanceText, organizationBalanceTexts] = await Promise.all([
    userId
      ? fetchBalanceText(() => fetchBalance(token, `/api/v1/users/${encodeURIComponent(userId)}/balance`, deps))
      : Promise.resolve(undefined),
    Promise.all(
      organizations.map(async (organization) => {
        const organizationId = organization.organizationId?.trim();
        if (!organizationId) return undefined;
        return fetchBalanceText(() =>
          fetchBalance(token, `/api/v1/organizations/${encodeURIComponent(organizationId)}/balance`, deps),
        );
      }),
    ),
  ]);
  const organizationChoices = organizations.flatMap<ClineAccountChoice>((organization, index) => {
    const organizationId = organization.organizationId?.trim();
    const label = formatOrganizationLabel(organization, organizationBalanceTexts[index]);
    if (!organizationId || !label) return [];
    return [{ id: organizationId, label, organization }];
  });
  return [
    {
      id: PERSONAL_ACCOUNT_ID,
      label: personalAccountLabel(!activeOrganization, personalBalanceText),
      organization: null,
    },
    ...organizationChoices,
  ];
}

export async function switchClineAccountChoice(
  token: string,
  choice: ClineAccountChoice,
  deps: ClineAccountDeps = {},
): Promise<string> {
  const organizationId =
    choice.id === PERSONAL_ACCOUNT_ID ? null : choice.organization?.organizationId?.trim();
  if (choice.id !== PERSONAL_ACCOUNT_ID && !organizationId) {
    throw new Error("Selected organization did not include an organization id");
  }
  await switchClineOrganization(token, organizationId ?? null, deps);
  return organizationId ? (choice.organization?.name?.trim() ?? organizationId) : "Personal account";
}

/** ClinePass always uses the personal account after login. */
export function createClinePersonalSelection(deps: ClineAccountDeps = {}) {
  return async function selectPersonal(
    credentials: OAuthCredentials,
    callbacks: OAuthLoginCallbacks,
  ): Promise<void> {
    await switchClineOrganization(getClineApiKey(credentials), null, deps);
    callbacks.onProgress?.("Cline active account: Personal account");
  };
}

/** After `/login cline`, let the user pick personal or an organization when there is a choice. */
export function createClineOrganizationSelection(deps: ClineAccountDeps = {}) {
  return async function selectOrganization(
    credentials: OAuthCredentials,
    callbacks: OAuthLoginCallbacks,
  ): Promise<void> {
    const token = getClineApiKey(credentials);
    const choices = await loadClineAccountChoices(token, deps);
    if (choices.length <= 1) return;
    if (typeof callbacks.onSelect !== "function") {
      callbacks.onProgress?.(
        "Cline login complete. Use /cline-org later if you need to switch accounts.",
      );
      return;
    }
    const selectedId = await callbacks.onSelect({
      message: "Choose your active Cline account",
      options: choices.map((choice) => ({ id: choice.id, label: choice.label })),
    });
    if (!selectedId) return;
    const choice = choices.find((candidate) => candidate.id === selectedId);
    if (!choice) return;
    const name = await switchClineAccountChoice(token, choice, deps);
    callbacks.onProgress?.(`Cline active account: ${name}`);
  };
}

async function getClineAccountToken(ctx: {
  modelRegistry: { getApiKeyForProvider(provider: string): Promise<string | undefined> };
}): Promise<string> {
  const token = await ctx.modelRegistry.getApiKeyForProvider("cline");
  if (!token) throw new Error("No Cline OAuth credentials found. Run /login cline first.");
  return token;
}

/** Handler for `/cline-org`. */
export function createClineOrgCommand(deps: ClineAccountDeps = {}) {
  return async function clineOrg(
    _args: string,
    ctx: ExtensionCommandContext | ExtensionContext,
  ): Promise<void> {
    const commandCtx = ctx as ExtensionCommandContext;
    if (!commandCtx.hasUI) throw new Error("/cline-org requires an interactive UI");
    const token = await getClineAccountToken(commandCtx);
    const choices = await loadClineAccountChoices(token, deps);
    const label = await commandCtx.ui.select(
      "Active Cline account",
      choices.map((choice) => choice.label),
    );
    if (!label) return;
    const choice = choices.find((candidate) => candidate.label === label);
    if (!choice) return;
    const name = await switchClineAccountChoice(token, choice, deps);
    commandCtx.ui.notify(`Cline active account: ${name}`, "info");
  };
}
