// Metadata checks for the Fireworks (Nexus) provider extension.
// Run from the repo root: npm test
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";


const fireworksLib = await import(new URL("../lib/fireworks.ts", import.meta.url));
const fireworks = { ...fireworksLib, default: (await import(new URL("../providers/fireworks.ts", import.meta.url))).default };

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const tmp = fs.mkdtempSync(join(os.tmpdir(), "fireworks-provider-"));
try {
  // --- launcher detection and the command Pi runs -------------------------
  assert.equal(fireworks.nexusLauncher(tmp), undefined, "no launcher yet");
  assert.equal(fireworks.nexusKeyCommand(tmp), undefined, "no command without launcher");

  const bin = join(tmp, ".local", "bin");
  fs.mkdirSync(bin, { recursive: true });
  const launcher = join(bin, "nexus");
  fs.writeFileSync(launcher, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  assert.equal(fireworks.nexusLauncher(tmp), launcher);
  assert.equal(fireworks.nexusKeyExporter(tmp), undefined, "no lean exporter yet");
  const unsetPrefix =
    "unset NODE_OPTIONS NODE_PATH LD_PRELOAD LD_LIBRARY_PATH LD_AUDIT " +
    "DYLD_INSERT_LIBRARIES DYLD_LIBRARY_PATH DYLD_FRAMEWORK_PATH " +
    "BASH_ENV ENV OPENSSL_CONF OPENSSL_MODULES OPENSSL_ENGINES;";
  assert.equal(
    fireworks.nexusKeyCommand(tmp),
    `!${unsetPrefix} NEXUS_NO_UPDATE_CHECK=1 ${launcher} key export --stored-only`,
    "older installs fall back to the launcher's stored-only export without its update check",
  );

  // Lean exporter: Pi's 10s shell-command budget is too tight for the full CLI.
  const exporterDir = join(tmp, ".nexus", "cli", "packages", "setup-cli", "bin");
  fs.mkdirSync(exporterDir, { recursive: true });
  const exporter = join(exporterDir, "nexus-key-export.mjs");
  fs.writeFileSync(exporter, "// lean key export\n");
  assert.equal(fireworks.nexusKeyExporter(tmp), exporter);
  assert.equal(
    fireworks.nexusKeyCommand(tmp),
    `!${unsetPrefix} ${process.execPath} ${exporter} --home ${tmp} key export --stored-only`,
    "prefers the lean exporter with Pi's Node and an explicit home",
  );

  // Pi runs the command through /bin/sh. Prove the generated command works
  // there and keeps a home path with spaces as one argument.
  const spacedHome = join(tmp, "home with space");
  const spacedBin = join(spacedHome, ".local", "bin");
  const spacedExporterDir = join(spacedHome, ".nexus", "cli", "packages", "setup-cli", "bin");
  fs.mkdirSync(spacedBin, { recursive: true });
  fs.mkdirSync(spacedExporterDir, { recursive: true });
  fs.writeFileSync(join(spacedBin, "nexus"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(
    join(spacedExporterDir, "nexus-key-export.mjs"),
    `const args = process.argv.slice(2);
if (args.length !== 5 || args[0] !== "--home" || args[2] !== "key" || args[3] !== "export" || args[4] !== "--stored-only") {
  console.error("unexpected argv: " + JSON.stringify(args));
  process.exit(1);
}
process.stdout.write("fw_fixture " + args[1]);
`,
  );
  const spacedCommand = fireworks.nexusKeyCommand(spacedHome);
  const previousNodeOptions = process.env.NODE_OPTIONS;
  try {
    // If the command did not clear NODE_OPTIONS, Node would fail to start the
    // exporter before it ever reaches the keychain.
    process.env.NODE_OPTIONS = "--require /nonexistent/must-not-load.js";
    assert.equal(
      execSync(spacedCommand.slice(1), { encoding: "utf-8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] }),
      `fw_fixture ${spacedHome}`,
      "passes the home as one shell argument and ignores code-loading env vars",
    );
  } finally {
    if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previousNodeOptions;
  }

  // --- expiry state -------------------------------------------------------
  const stateFile = join(tmp, ".nexus", "minted-key.json");
  fs.mkdirSync(join(tmp, ".nexus"), { recursive: true });
  assert.equal(fireworks.readKeyExpiry(tmp), undefined, "no state file");

  fs.writeFileSync(stateFile, "not json");
  assert.equal(fireworks.readKeyExpiry(tmp), undefined, "unparseable state file");

  fs.writeFileSync(stateFile, JSON.stringify({ expiresAt: "soon" }));
  assert.equal(fireworks.readKeyExpiry(tmp), undefined, "unparseable date");

  const inSixDays = new Date(Date.now() + 6 * DAY);
  fs.writeFileSync(stateFile, JSON.stringify({ keyId: "k", expiresAt: inSixDays.toISOString() }));
  assert.equal(fireworks.readKeyExpiry(tmp)?.toISOString(), inSixDays.toISOString());

  const now = Date.parse("2026-12-30T00:00:00Z");
  assert.equal(fireworks.expiryWarning(undefined, now), undefined, "no expiry known");
  assert.equal(
    fireworks.expiryWarning(new Date(now + 7 * DAY), now),
    undefined,
    "a week out is not worth a notice",
  );
  assert.match(
    fireworks.expiryWarning(new Date(now + 5 * HOUR), now) ?? "",
    /expires in 5h/,
    "short notice before expiry",
  );
  assert.match(
    fireworks.expiryWarning(new Date(now + DAY), now) ?? "",
    /expires in 24h/,
    "day-scale notice",
  );
  assert.match(
    fireworks.expiryWarning(new Date(now - HOUR), now) ?? "",
    /has expired/,
    "expired key says so",
  );

  // --- registration and the session-start notice --------------------------
  const previousHome = process.env.HOME;
  try {
    process.env.HOME = join(tmp, "empty");
    let calls = 0;
    fireworks.default({
      registerProvider() {
        calls += 1;
      },
      on() {
        throw new Error("no handlers without nexus");
      },
    });
    assert.equal(calls, 0, "not registered without nexus");

    process.env.HOME = tmp;
    fs.writeFileSync(stateFile, JSON.stringify({ expiresAt: new Date(Date.now() + 7 * DAY).toISOString() }));
    const handlers = new Map();
    let registered;
    fireworks.default({
      registerProvider(id, config) {
        registered = { id, config };
      },
      on(event, handler) {
        handlers.set(event, handler);
      },
    });
    assert.equal(registered.id, "fireworks");
    assert.equal(registered.config.name, "Nexus");
    assert.equal(registered.config.apiKey, fireworks.nexusKeyCommand(tmp));
    assert.equal(typeof registered.config.refreshModels, "function", "trims the catalog");

    const notifications = [];
    const ctx = { ui: { notify: (message, level) => notifications.push({ message, level }) } };
    handlers.get("session_start")({}, ctx);
    assert.deepEqual(notifications, [], "quiet while the key is fresh");

    fs.writeFileSync(stateFile, JSON.stringify({ expiresAt: new Date(Date.now() - HOUR).toISOString() }));
    handlers.get("session_start")({}, ctx);
    assert.equal(notifications.length, 1, "one notice once the key lapses");
    assert.equal(notifications[0].level, "warning");
    assert.match(notifications[0].message, /nexus login/);
  } finally {
    process.env.HOME = previousHome;
  }

  // --- catalog filtering --------------------------------------------------
  const catalog = {
    models: [
      { id: "accounts/fireworks/models/glm-5p3", shortId: "glm-5p3", serverlessMode: "standard" },
      { id: "accounts/fireworks/routers/glm-latest", shortId: "glm-latest" },
      { id: "accounts/fireworks/routers/glm-5p3-spot", shortId: "glm-5p3-spot", serverlessMode: "spot" },
      { id: "accounts/fireworks/routers/glm-5p3-flex-spot", pricing: { tier: "flex-spot" } },
    ],
  };
  const offered = fireworks.catalogIds(catalog);
  assert(offered instanceof Set);
  assert.equal(offered.size, 4, "two ids per offered row");
  assert(offered.has("accounts/fireworks/models/glm-5p3"));
  assert(offered.has("glm-latest"));
  assert(!offered.has("accounts/fireworks/routers/glm-5p3-spot"), "spot rows are never offered");
  assert(!offered.has("accounts/fireworks/routers/glm-5p3-flex-spot"), "flex-spot rows are never offered");
  assert.equal(fireworks.catalogIds({ models: [] }), undefined, "empty catalog is not a filter");
  assert.equal(fireworks.catalogIds({}), undefined, "garbage catalog is not a filter");

  const stored = [
    { id: "accounts/fireworks/models/glm-5p3", name: "GLM 5.3", reasoning: true, contextWindow: 1 },
    { id: "accounts/fireworks/routers/glm-latest", name: "GLM Latest", reasoning: true, contextWindow: 2 },
    { id: "accounts/fireworks/routers/glm-5p3-spot", name: "GLM 5.3 Spot", reasoning: true, contextWindow: 3 },
  ];
  const kept = fireworks.keepOfferedModels(stored, offered);
  assert.deepEqual(kept.map((m) => m.id), [
    "accounts/fireworks/models/glm-5p3",
    "accounts/fireworks/routers/glm-latest",
  ]);
  assert.deepEqual(kept[0], stored[0], "metadata passes through untouched");

  // --- short ids for the picker -------------------------------------------
  assert.equal(
    fireworks.shortModelId("accounts/fireworks/models/deepseek-v4p1-flash"),
    "deepseek-v4p1-flash",
  );
  assert.equal(fireworks.shortModelId("accounts/fireworks/routers/kimi-latest"), "kimi-latest");
  assert.equal(fireworks.shortModelId("accounts/fireworks/models/foo[1m]"), "foo[1m]");
  assert.equal(fireworks.shortModelId("accounts/acme/deployments/dep-1"), "accounts/acme/deployments/dep-1");
  assert.equal(fireworks.shortModelId("already-short"), "already-short");

  const shortened = fireworks.shortPickerModels(stored);
  assert.deepEqual(shortened.map((m) => m.id), ["glm-5p3", "glm-latest", "glm-5p3-spot"]);
  assert.deepEqual(shortened[0], { ...stored[0], id: "glm-5p3" }, "other fields survive the rename");

  // refreshModels returns the account's models with short ids. Use a private
  // home so the real Nexus install on this machine cannot influence the test.
  const fakeHome = join(tmp, "refresh-home");
  const fakeBin = join(fakeHome, ".local", "bin");
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.writeFileSync(
    join(fakeBin, "nexus"),
    `#!/bin/sh\necho '${JSON.stringify(catalog)}'\n`,
    { mode: 0o755 },
  );
  const previousHomeForRefresh = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    fireworks.resetCatalogCache();
    const pickerRegistered = {};
    fireworks.default({
      registerProvider(id, config) {
        pickerRegistered.id = id;
        pickerRegistered.config = config;
      },
      on() {},
    });
    const refreshed = await pickerRegistered.config.refreshModels({
      stored: { models: stored },
      allowNetwork: false,
      signal: new AbortController().signal,
      publish: async () => true,
    });
    assert.deepEqual(refreshed.map((m) => m.id), ["glm-5p3", "glm-latest"]);
  } finally {
    process.env.HOME = previousHomeForRefresh;
    fireworks.resetCatalogCache();
  }

  // --- stored catalog gives short ids before the first refresh -------------
  const storeDir = join(tmp, "agent-store");
  fs.mkdirSync(storeDir, { recursive: true });
  fs.writeFileSync(
    join(storeDir, "models-store.json"),
    JSON.stringify({ fireworks: { models: stored } }),
  );
  assert.deepEqual(
    fireworks.loadStoredFireworksModels(storeDir)?.map((m) => m.id),
    ["accounts/fireworks/models/glm-5p3", "accounts/fireworks/routers/glm-latest", "accounts/fireworks/routers/glm-5p3-spot"],
  );
  assert.equal(fireworks.loadStoredFireworksModels(join(tmp, "no-store")), undefined);

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = storeDir;
  process.env.HOME = fakeHome;
  try {
    fireworks.resetCatalogCache();
    const startupRegistered = {};
    fireworks.default({
      registerProvider(id, config) {
        startupRegistered.id = id;
        startupRegistered.config = config;
      },
      on() {},
    });
    assert.deepEqual(
      startupRegistered.config.models.map((m) => m.id),
      ["glm-5p3", "glm-latest"],
      "registers short ids immediately from the stored catalog",
    );
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    process.env.HOME = previousHomeForRefresh;
    fireworks.resetCatalogCache();
  }

  // --- reading the catalog from the CLI -----------------------------------
  fireworks.resetCatalogCache();
  const shimDir = join(tmp, "shim");
  const shimBin = join(shimDir, ".local", "bin");
  fs.mkdirSync(shimBin, { recursive: true });
  const shim = join(shimBin, "nexus");
  fs.writeFileSync(shim, `#!/bin/sh\necho '${JSON.stringify(catalog)}'\n`, { mode: 0o755 });
  const viaShim = fireworks.nexusCatalogIds(shimDir);
  assert(viaShim?.has("glm-latest"), "reads `nexus model list --json`");
  assert(!viaShim?.has("accounts/fireworks/routers/glm-5p3-spot"));

  fireworks.resetCatalogCache();
  fs.writeFileSync(shim, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.equal(fireworks.nexusCatalogIds(shimDir), undefined, "a failing CLI leaves the catalog alone");

  fireworks.resetCatalogCache();
  assert.equal(fireworks.nexusCatalogIds(join(tmp, "nowhere")), undefined, "no launcher, no catalog");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log("fireworks extension: ok");
