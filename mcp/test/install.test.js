import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { meterConfig, serviceEnv } from "../install.js";

test("the plugin supplies commands and an explicit-only skill, never a second stdio server", () => {
  const root = join(import.meta.dirname, "..");
  const plugin = JSON.parse(readFileSync(join(root, ".codex-plugin/plugin.json")));
  assert.equal(plugin.mcpServers, undefined);
  assert.equal(existsSync(join(root, ".mcp.json")), false);
  assert.match(readFileSync(join(root, "skills/codex-quota/agents/openai.yaml"), "utf8"), /allow_implicit_invocation: false/);
});

test("an upgrade replaces only the Meter transport, preserves plugin disabling and is idempotent", () => {
  const user = '[mcp_servers.other]\ncommand = "other"\n';
  const plugin = '[plugins."codex-meter@codex-meter-local"]\nenabled = false\n';
  const old = user + '[mcp_servers.codex-meter]\ncommand = "node"\nargs = ["server.js"]\nenv_vars = ["CODEX_HOME"]\n' + plugin;
  const connection = { port: 43210, headers: "/home/user/.codex-meter/service/headers.json" };
  const migrated = meterConfig(old, connection);
  assert.ok(migrated.startsWith(user));
  assert.ok(migrated.endsWith(plugin));
  assert.match(migrated, /url = "http:\/\/127.0.0.1:43210\/mcp"/);
  assert.match(migrated, /http_headers_helper/);
  assert.doesNotMatch(migrated, /server\.js|Bearer/);
  assert.equal(meterConfig(migrated, connection), migrated);
  assert.equal(meterConfig(old), user + plugin);
  assert.equal(meterConfig(user), user);
  assert.equal(meterConfig(meterConfig("", connection), connection), meterConfig("", connection));
  assert.throws(() => meterConfig(old.replace("env_vars", "custom"), connection), /Refusing/);
});

test("launchd gets the profile and proxy variables without copying other shell secrets", () => {
  const env = serviceEnv({ HTTP_PROXY: "local", all_proxy: "test", no_proxy: "localhost", PATH: ".", SECRET: "secret" },
    "/opt/bin/node", "/home/user/bin/codex", "/home/user/work");
  assert.deepEqual(env, { HTTP_PROXY: "local", all_proxy: "test", no_proxy: "localhost",
    PATH: "/opt/bin:/home/user/bin:/usr/bin:/bin:/usr/sbin:/sbin", CODEX_HOME: "/home/user/work" });
});
