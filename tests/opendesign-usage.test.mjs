// Behavior checks for the OpenDesign usage bar extension.
// Run from the repo root: node --test tests/opendesign-usage.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { makeCtx, makePiHarness, tempDir } from "./harness.mjs";


const usage = await import(new URL("../lib/opendesign-usage.ts", import.meta.url));
const agentDir = tempDir("opendesign-footer-").dir;
const footerModuleDir = path.join(
  agentDir,
  "npm/node_modules/@juanbenjumea/pi-dynamic-footer/node_modules/@juanbenjumea/pi-provider-usage-fetcher/dist/lib/provider",
);
mkdirSync(footerModuleDir, { recursive: true });
writeFileSync(
  path.join(footerModuleDir, "../../package.json"),
  JSON.stringify({ name: "@juanbenjumea/pi-provider-usage-fetcher", type: "module" }),
);
const footerModule = path.join(footerModuleDir, "dispatch.js");
writeFileSync(
  footerModule,
  [
    "export const PROVIDER_MAP = {};",
    "export const PROVIDER_FETCHERS = {};",
    "export function detectProvider(id) { return PROVIDER_MAP[id]; }",
    "export async function fetchProviderUsage(id, options) { const fetcher = PROVIDER_FETCHERS[id]; return fetcher ? fetcher(options) : undefined; }",
  ].join("\n"),
);
const now = Date.parse("2026-12-28T10:00:00Z");
const isolatedEnv = {
  HOME: "/nonexistent",
  PI_CODING_AGENT_DIR: "/nonexistent",
  PI_QUOTA_SESSIONS_FILE: "/nonexistent",
};

// --- dashboard parsing -----------------------------------------------------
const dashboard = {
  designPlanWindows: [
    { kind: "5h", limitCredits: 100, remainingCredits: 75, resetsAt: "2026-12-28T15:00:00Z" },
    { kind: "7d", limitCredits: 1000, remainingCredits: 200, resetsAt: "2027-01-04T00:00:00Z" },
    { kind: "other", limitCredits: 10, remainingCredits: 5 },
  ],
};
const parsed = usage.parseOpenDesignDashboard(dashboard, now);
assert.equal(parsed.provider, "opendesign");
assert.equal(parsed.windows.length, 2);
assert.equal(parsed.windows[0].label, "5h");
assert.equal(parsed.windows[0].usedPercent, 25);
assert.equal(parsed.windows[0].windowMinutes, 300);
assert.equal(parsed.windows[0].kind, "session");
assert.equal(parsed.windows[0].resetsIn, "5h");
assert.equal(parsed.windows[1].label, "Week");
assert.equal(parsed.windows[1].usedPercent, 80);
assert.equal(parsed.windows[1].windowMinutes, 10_080);
assert.equal(parsed.windows[1].kind, "weekly");
assert.equal(parsed.windows[1].resetsIn, "6d14h");
assert.equal(usage.parseOpenDesignDashboard({}, now).error, "invalid-response");

// --- credentials -----------------------------------------------------------
assert.equal(
  usage.resolveOpenDesignCookie(
    { ...isolatedEnv, OPENDESIGN_SESSION_COOKIE: "session=abc" },
    "/nonexistent",
  ),
  "session=abc",
);
assert.equal(
  usage.resolveOpenDesignWorkspaceId(
    { ...isolatedEnv, OPENDESIGN_WORKSPACE_ID: "ws-env" },
    "/nonexistent",
  ),
  "ws-env",
);

const sessionTmp = tempDir("od-session-");
try {
  const sessionsFile = path.join(sessionTmp.dir, "quota-sessions.json");
  writeFileSync(
    sessionsFile,
    JSON.stringify({ opendesign: { cookie: "session=file", workspaceId: "ws-file" } }),
  );
  const env = { HOME: "/nonexistent" };
  assert.equal(usage.resolveOpenDesignCookie(env, sessionTmp.dir), "session=file");
  assert.equal(usage.resolveOpenDesignWorkspaceId(env, sessionTmp.dir), "ws-file");
} finally {
  sessionTmp.cleanup();
}

// --- fetching --------------------------------------------------------------
const calls = [];
const fakeFetch = async (url, init) => {
  calls.push({ url: String(url), headers: init.headers });
  if (String(url).endsWith("/workspaces/current")) {
    return { ok: true, status: 200, json: async () => ({ workspaceId: "ws-resolved" }) };
  }
  return { ok: true, status: 200, json: async () => dashboard };
};
const fetched = await usage.fetchOpenDesignUsage({
  fetchImpl: fakeFetch,
  env: { ...isolatedEnv, OPENDESIGN_SESSION_COOKIE: "session=abc" },
  now: () => now,
  agentDir: "/nonexistent",
});
assert.equal(calls.length, 2);
assert.equal(calls[0].url, "https://amr-api.open-design.ai/api/v1/workspaces/current");
assert.equal(calls[0].headers.cookie, "session=abc");
assert.equal(calls[1].url, "https://amr-api.open-design.ai/api/v1/workspaces/ws-resolved/billing/snapshot");
assert.equal(calls[1].headers.cookie, "session=abc");
assert.equal(calls[1].headers["x-vela-workspace-id"], "ws-resolved");
assert.equal(fetched.provider, "opendesign");
assert.equal(fetched.windows.length, 2);

const directCalls = [];
const directFetch = async (url, init) => {
  directCalls.push({ url: String(url), headers: init.headers });
  return { ok: true, status: 200, json: async () => dashboard };
};
await usage.fetchOpenDesignUsage({
  fetchImpl: directFetch,
  env: {
    ...isolatedEnv,
    OPENDESIGN_SESSION_COOKIE: "session=abc",
    OPENDESIGN_WORKSPACE_ID: "ws-direct",
  },
  now: () => now,
  agentDir: "/nonexistent",
});
assert.equal(directCalls.length, 1);
assert.equal(directCalls[0].url, "https://amr-api.open-design.ai/api/v1/workspaces/ws-direct/billing/snapshot");

assert.equal(
  await usage.fetchOpenDesignUsage({
    fetchImpl: fakeFetch,
    env: { ...isolatedEnv },
    now: () => now,
    agentDir: "/nonexistent",
  }),
  null,
);

const expired = await usage.fetchOpenDesignUsage({
  fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }),
  env: { ...isolatedEnv, OPENDESIGN_SESSION_COOKIE: "session=abc", OPENDESIGN_WORKSPACE_ID: "ws" },
  now: () => now,
  agentDir: "/nonexistent",
});
assert.equal(expired.error, "auth-expired");

// --- runtime registration in the footer's usage fetcher --------------------
const patched = await usage.patchFooterUsageProvider(fakeFetch, {
  ...isolatedEnv,
  OPENDESIGN_SESSION_COOKIE: "session=abc",
  OPENDESIGN_WORKSPACE_ID: "ws-direct",
  PI_CODING_AGENT_DIR: agentDir,
});
assert.equal(patched, true);
const dispatch = await import(new URL(`file://${footerModule}`));
assert.equal(dispatch.detectProvider("opendesign"), "opendesign");
assert.equal(dispatch.detectProvider("open-design"), "opendesign");
const fromFooter = await dispatch.fetchProviderUsage("opendesign");
assert.equal(fromFooter.provider, "opendesign");
assert.equal(fromFooter.windows.length, 2);

// --- extension wiring ------------------------------------------------------
const harness = makePiHarness();
const ctx = makeCtx();
const extension = usage.createOpenDesignUsageExtension({
  fetch: fakeFetch,
  env: {
    ...isolatedEnv,
    OPENDESIGN_SESSION_COOKIE: "session=abc",
    OPENDESIGN_WORKSPACE_ID: "ws-direct",
    PI_CODING_AGENT_DIR: agentDir,
  },
  now: () => now,
  agentDir,
});
await extension(harness.pi);
await harness.runCommand("opendesign-usage", "", ctx);
assert.equal(ctx.ui.notifications.length, 1);
assert.ok(ctx.ui.notifications[0].message.includes("OpenDesign"));
assert.ok(ctx.ui.notifications[0].message.includes("5h: 25% used"));

console.log("opendesign-usage: all checks passed");
