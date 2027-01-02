// Entry point smoke test: the package loads and registers every provider.
import assert from "node:assert/strict";
import { join } from "node:path";
import { tempDir } from "./harness.mjs";

const home = tempDir("custom-providers-home-").dir;
const agent = tempDir("custom-providers-agent-").dir;
const saved = {
  HOME: process.env.HOME,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  OPENDESIGN_API_KEY: process.env.OPENDESIGN_API_KEY,
  OPENDESIGN_MODEL: process.env.OPENDESIGN_MODEL,
  OPENDESIGN_MODELS_CACHE: process.env.OPENDESIGN_MODELS_CACHE,
  OPENDESIGN_DISABLE: process.env.OPENDESIGN_DISABLE,
  DL_API_KEY: process.env.DL_API_KEY,
  PI_ENABLE_CHEAPER_INFERENCE: process.env.PI_ENABLE_CHEAPER_INFERENCE,
  PI_ENABLE_FREEAI: process.env.PI_ENABLE_FREEAI,
};
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = home;
process.env.PI_CODING_AGENT_DIR = agent;
process.env.OPENDESIGN_MODELS_CACHE = join(agent, "opendesign-models.json");
delete process.env.OPENDESIGN_API_KEY;
delete process.env.OPENDESIGN_MODEL;
delete process.env.OPENDESIGN_DISABLE;
delete process.env.DL_API_KEY;
delete process.env.PI_ENABLE_CHEAPER_INFERENCE;
delete process.env.PI_ENABLE_FREEAI;

try {
  const { default: customProviders } = await import(new URL("../index.ts", import.meta.url));
  const providers = [];
  const commands = [];
  const pi = {
    registerProvider(name, config) {
      providers.push({ name, config });
    },
    registerCommand(name) {
      commands.push(name);
    },
    on() {},
  };

  await customProviders(pi);

  const names = providers.map((provider) => provider.name).sort();
  assert.deepEqual(names, [
    "cline",
    "cline-pass",
    "command-code",
    "opendesign",
    "openference",
    "routerplus",
    "synthetic",
    "tarka",
    "umans",
  ]);
  assert.ok(commands.includes("opendesign-refresh"));
  assert.ok(commands.includes("opendesign-usage"));
  assert.ok(commands.includes("routerplus-usage"));
  assert.ok(commands.includes("dl-relogin"));
  assert.ok(commands.includes("dl-usage"));
  assert.ok(commands.includes("provider-doctor"));
  console.log("custom-providers entry point: ok");
} finally {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
