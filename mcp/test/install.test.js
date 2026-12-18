import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { install, meterConfig, serviceEnv } from "../install.js";

const label = "io.github.axisrow.codex-meter";
const shipped = ["budget.js", "codex.js", "collector.js", "hook.js", "server.js", "store.js"];
const domain = "gui/" + process.getuid();
const job = domain + "/" + label;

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

test("other TOML forms of the Meter are refused, not duplicated", () => {
  const connection = { port: 43210, headers: "/home/user/.codex-meter/service/headers.json" };
  const refusing = /Custom codex-meter configuration found\. Refusing to overwrite it\./;
  // Every valid way to define mcp_servers.codex-meter without the header the installer replaces.
  for (const source of [
    'mcp_servers.codex-meter.command = "node"\n',
    'mcp_servers."codex-meter".command = "node"\n',
    "[mcp_servers.'codex-meter'.env]\nTOKEN = \"x\"\n",
    'mcp_servers = { codex-meter = { command = "node" } }\n',
    'mcp_servers = { codex-meter.command = "node" }\n',
    'mcp_servers = { other = { command = "x" }, codex-meter = { command = "node" } }\n',
    '[mcp_servers]\ncodex-meter = { command = "node" }\n',
    '[mcp_servers]\n"codex-meter" = { command = "node" }\n',
    "[mcp_servers]\n'codex-meter'.command = \"node\"\n",
    '["mcp_servers"."codex-meter"]\ncommand = "node"\n',
    '["mcp_servers".\'codex-meter\']\n',
    '[mcp_servers.codex-meter.env]\n',
    '[mcp_servers.codex-meter.env]\nTOKEN = "x"\n',
    '[[mcp_servers.codex-meter.env]]\nTOKEN = "x"\n',
  ]) {
    assert.throws(() => meterConfig(source, connection), refusing, source);
    assert.throws(() => meterConfig(source), refusing, source);
  }
  // A header the installer recognizes is replaced, whichever quotes and spaces it uses.
  for (const source of [
    "[ mcp_servers . 'codex-meter' ]\ncommand = \"node\"\n",
    "[mcp_servers.'codex-meter']\ncommand = \"node\"\n",
  ]) {
    const migrated = meterConfig(source, connection);
    assert.match(migrated, /url = "http:\/\/127\.0\.0\.1:43210\/mcp"/, source);
    assert.doesNotMatch(migrated, /command = "node"/, source);
  }
  // Other servers, a comment, another table, an empty table or a value that merely names it.
  for (const source of [
    'mcp_servers.other.command = "other"\n',
    "'mcp_servers'.'other'.command = \"other\"\n",
    '[mcp_servers]\n',
    '[mcp_servers]\nother = { command = "other" }\n',
    '[mcp_servers]\ncodex-meter-other = { command = "other" }\n',
    '[mcp_servers]\ncommand = "mcp_servers.codex-meter"\n',
    '[mcp_servers]\nother.codex-meter = { command = "other" }\n',
    // A quoted key with a dot is one name, not a path.
    "'mcp_servers.codex-meter' = { command = \"node\" }\n",
    '"mcp_servers.codex-meter" = { command = "node" }\n',
    '[other.mcp_servers]\ncodex-meter = { command = "other" }\n',
    '# mcp_servers.codex-meter.command = "node"\n',
    '[plugins.codex-meter]\ncodex-meter = { enabled = true }\n',
    // Invalid TOML, but not a reason to fail before anything was changed.
    '[mcp_servers\ncommand = "other"\n',
  ]) {
    assert.match(meterConfig(source, connection), /\[mcp_servers\.codex-meter\]/, source);
    assert.equal(meterConfig(source), source, source);
  }
});

test("a sub-table of the Meter next to its header is refused as custom configuration", () => {
  const connection = { port: 43210, headers: "/home/user/.codex-meter/service/headers.json" };
  const refusing = /Custom codex-meter configuration found\. Refusing to overwrite it\./;
  // The same setting that refuses as a key of the section refuses as a sub-table, before or after it.
  for (const source of [
    '[mcp_servers.codex-meter]\nenv = { CODEX_HOME = "/work" }\n',
    '[mcp_servers.codex-meter]\ncommand = "node"\n[mcp_servers.codex-meter.env]\nCODEX_HOME = "/work"\n',
    '[mcp_servers.codex-meter.env]\nCODEX_HOME = "/work"\n[mcp_servers.codex-meter]\ncommand = "node"\n',
  ]) {
    assert.throws(() => meterConfig(source, connection), refusing, source);
    assert.throws(() => meterConfig(source), refusing, source);
  }
});

test("launchd gets the profile and proxy variables without copying other shell secrets", () => {
  const env = serviceEnv({ HTTP_PROXY: "local", all_proxy: "test", no_proxy: "localhost", PATH: ".", SECRET: "secret" },
    "/opt/bin/node", "/home/user/bin/codex", "/home/user/work");
  assert.deepEqual(env, { HTTP_PROXY: "local", all_proxy: "test", no_proxy: "localhost",
    PATH: "/opt/bin:/home/user/bin:/usr/bin:/bin:/usr/sbin:/sbin", CODEX_HOME: "/home/user/work" });
});

// A throwaway machine: its own home, plugin checkout and which, plutil and launchctl.
function machine(t) {
  const work = mkdtempSync(join(tmpdir(), "meter-install-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const home = join(work, "home");
  const bin = join(work, "bin");
  const source = join(work, "plugin", "mcp");
  for (const dir of [bin, source, join(work, "plugin", ".codex")]) mkdirSync(dir, { recursive: true });
  // Each file carries its own name, so the copied service shows what came from where.
  writeFileSync(join(source, "package.json"), "package.json");
  for (const file of [...shipped, "node_modules/dep/index.js"]) {
    mkdirSync(dirname(join(source, file)), { recursive: true });
    writeFileSync(join(source, file), file);
  }
  const stored = name => JSON.stringify(join(work, name));
  const tool = (name, script) => writeFileSync(join(bin, name), "#!/bin/sh\n" + script, { mode: 0o700 });
  // The path of each program can change or disappear between installations.
  writeFileSync(join(work, "node"), process.execPath);
  writeFileSync(join(work, "codex"), "/opt/codex/bin/codex");
  tool("which", `case "$1" in codex) cat ${stored("codex")} 2>/dev/null || exit 1 ;; node) cat ${stored("node")} 2>/dev/null || exit 1 ;; *) exit 1 ;; esac\n`);
  // Like plutil, it returns the same text for the same manifest.
  tool("plutil", "cat\n");
  // The agent counts as loaded while the marker exists.
  tool("launchctl", `echo "$*" >> ${stored("launchctl")}
case "$1" in bootstrap) touch ${stored("loaded")} ;; bootout) rm -f ${stored("loaded")} ;; print) test -e ${stored("loaded")} ;; esac
`);
  const log = name => existsSync(join(work, name)) ? readFileSync(join(work, name), "utf8").trim().split("\n") : [];
  // What the installer did to the agent, without its read-only status queries.
  const agent = () => log("launchctl").filter(line => !line.startsWith("print "));
  // The installer reports its result on stdout.
  const printed = t.mock.method(console, "log", () => {});
  return {
    work, home, source, agent, printed,
    service: join(home, ".codex-meter", "service"),
    plist: join(home, "Library/LaunchAgents", label + ".plist"),
    config: join(home, ".codex", "config.toml"),
    local: join(work, "plugin", ".codex", "config.toml"),
    options: { platform: "darwin", home, env: {}, source, which: join(bin, "which"), plutil: join(bin, "plutil"), launchctl: join(bin, "launchctl") },
  };
}

// Every file below a directory with its content.
function tree(dir, prefix = "") {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = join(dir, entry.name);
    return entry.isDirectory() ? [prefix + entry.name + "/", ...tree(file, prefix + entry.name + "/")]
      : [prefix + entry.name + " " + readFileSync(file, "utf8")];
  }).sort();
}

// The installed service as far as the installer can tell: it answers the MCP handshake.
async function meter(t) {
  const authorizations = [];
  const server = createServer((request, response) => {
    authorizations.push(request.headers.authorization);
    response.end('{"serverInfo":{"name":"codex-meter"}}');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close(() => {}));
  return { port: server.address().port, authorizations, server };
}

const until = async condition => {
  for (let i = 0; !condition(); i++) {
    assert.ok(i < 1000, "The installer did not reach the handshake");
    await wait(10);
  }
};

test("installation writes the service, the agent and the client configuration", async t => {
  const m = machine(t);
  const { port, authorizations } = await meter(t);
  await install(label, { ...m.options, freePort: async () => port });
  assert.deepEqual(readdirSync(m.service).sort(), [...shipped, "headers.json", "node_modules", "package.json", "profile", "service.json"].sort());
  assert.equal(readFileSync(join(m.service, "hook.js"), "utf8"), "hook.js");
  assert.equal(readFileSync(join(m.service, "node_modules/dep/index.js"), "utf8"), "node_modules/dep/index.js");
  assert.deepEqual(JSON.parse(readFileSync(join(m.service, "service.json"), "utf8")), {
    port, codex: "/opt/codex/bin/codex",
    env: { CODEX_HOME: join(m.home, ".codex"),
      PATH: dirname(process.execPath) + ":/opt/codex/bin:/usr/bin:/bin:/usr/sbin:/sbin" },
  });
  const { Authorization } = JSON.parse(readFileSync(join(m.service, "headers.json"), "utf8"));
  assert.match(Authorization, /^Bearer [a-f0-9]{64}$/);
  assert.deepEqual(authorizations, [Authorization]);
  for (const file of ["service.json", "headers.json"]) assert.equal(statSync(join(m.service, file)).mode & 0o777, 0o600, file);
  assert.equal(readFileSync(join(m.service, "profile"), "utf8"), join(m.home, ".codex") + "\n");
  // The plist is what plutil made of the manifest.
  assert.deepEqual(JSON.parse(readFileSync(m.plist, "utf8")), {
    Label: label, ProgramArguments: [process.execPath, join(m.service, "server.js"), "--http"],
    EnvironmentVariables: { HOME: m.home }, KeepAlive: true, ThrottleInterval: 10,
  });
  assert.equal(readFileSync(m.config, "utf8"), '[mcp_servers.codex-meter]\nurl = "http://127.0.0.1:' + port + '/mcp"\n' +
    'http_headers_helper = "/bin/cat \'' + join(m.service, "headers.json") + '\'"\n');
  assert.deepEqual(m.agent(), ["bootstrap " + domain + " " + m.plist]);
  assert.deepEqual(readdirSync(join(m.home, ".codex-meter")), ["service"]);
  assert.deepEqual(m.printed.mock.calls.map(call => call.arguments), [["Codex Meter ready on 127.0.0.1:" + port]]);
});

test("a repeated installation keeps the port and the token and rewrites nothing", async t => {
  const m = machine(t);
  const { port } = await meter(t);
  // The port is chosen once: a repeated installation must take it from service.json.
  let choices = 0;
  const options = { ...m.options, freePort: async () => { assert.equal(++choices, 1, "The port was chosen again"); return port; } };
  await install(label, options);
  // Left behind by the previous version of the service.
  writeFileSync(join(m.service, "stale"), "");
  const files = () => [m.plist, m.config, join(m.service, "service.json"), join(m.service, "headers.json")];
  const before = files().map(file => readFileSync(file, "utf8"));
  // A rewritten file gets a new inode.
  const [plist, config] = [m.plist, m.config].map(file => statSync(file).ino);
  await install(label, options);
  assert.deepEqual(files().map(file => readFileSync(file, "utf8")), before);
  assert.deepEqual([m.plist, m.config].map(file => statSync(file).ino), [plist, config]);
  assert.ok(!existsSync(join(m.service, "stale")));
  assert.deepEqual(readdirSync(join(m.home, ".codex-meter")), ["service"]);
  assert.deepEqual(m.agent(), ["bootstrap " + domain + " " + m.plist, "bootout --wait " + job, "bootstrap " + domain + " " + m.plist]);
});

test("installation refuses to touch an unmanaged or customized machine", async t => {
  const serviceOf = profile => m => {
    mkdirSync(m.service, { recursive: true });
    writeFileSync(join(m.service, "service.json"), JSON.stringify({ env: { CODEX_HOME: profile } }));
  };
  const refused = "Custom codex-meter configuration found. Refusing to overwrite it.";
  const custom = source => m => {
    mkdirSync(dirname(m.config), { recursive: true });
    writeFileSync(m.config, source);
  };
  for (const [message, overrides, setup] of [
    ["LaunchAgents require macOS. Use server.js for standalone stdio.", { platform: "linux" }, () => {}],
    ["Meter already serves another Codex profile.", {}, serviceOf("/users/someone/.codex")],
    ["Unmanaged Meter installation found.", {}, m => mkdirSync(m.service, { recursive: true })],
    ["LaunchAgent label in use.", {}, m => writeFileSync(join(m.work, "loaded"), "")],
    [refused, {}, custom('[mcp_servers.codex-meter]\ncommand = "node"\nenabled = false\n')],
    [refused, {}, custom('mcp_servers.codex-meter.command = "node"\n')],
    [refused, {}, custom('[mcp_servers]\ncodex-meter = { command = "node" }\n')],
    [refused, {}, custom('mcp_servers = { codex-meter = { command = "node" } }\n')],
    [refused, {}, custom('[mcp_servers]\ncodex-meter.command = "node"\n')],
    [refused, {}, custom('mcp_servers = { other = { command = "x" }, codex-meter = { command = "node" } }\n')],
    [refused, {}, custom("'mcp_servers'.'codex-meter'.command = \"node\"\n")],
    [refused, {}, custom('[mcp_servers.codex-meter]\ncommand = "node"\n[mcp_servers.codex-meter.env]\nCODEX_HOME = "/work"\n')],
    [refused, {}, custom('[mcp_servers.codex-meter.env]\nCODEX_HOME = "/work"\n[mcp_servers.codex-meter]\ncommand = "node"\n')],
  ]) {
    const m = machine(t);
    setup(m);
    const before = tree(m.home);
    await assert.rejects(install(label, { ...m.options, freePort: async () => 1, ...overrides }), { message });
    assert.deepEqual(tree(m.home), before, message);
    assert.deepEqual(m.agent(), [], message);
  }
});

test("a failed upgrade restores the previous service, files and agent", async t => {
  const m = machine(t);
  const first = await meter(t);
  const options = { ...m.options, freePort: async () => first.port };
  await install(label, options);
  const plist = () => readFileSync(m.plist, "utf8");
  const installed = plist();
  const stale = join(m.service, "stale");
  const restarted = ["bootout --wait " + job, "bootstrap " + domain + " " + m.plist];
  writeFileSync(stale, "");
  writeFileSync(m.local, '[mcp_servers.codex-meter]\ncommand = "node"\n');
  // Each upgrade runs after Node moved, so its manifest differs from the installed one.
  const moved = join(m.work, "moved-node");
  symlinkSync(process.execPath, moved);
  writeFileSync(join(m.work, "node"), moved);
  const upgrade = () => JSON.stringify({
    Label: label, ProgramArguments: [moved, join(m.service, "server.js"), "--http"],
    EnvironmentVariables: { HOME: m.home }, KeepAlive: true, ThrottleInterval: 10,
  });

  // Nothing answers the handshake of the new service.
  await new Promise(resolve => first.server.close(resolve));
  t.mock.timers.enable({ apis: ["Date"] });
  const unanswered = install(label, options);
  await until(() => m.agent().length === 3);
  assert.equal(plist(), upgrade());
  assert.ok(!existsSync(stale));
  t.mock.timers.setTime(Date.now() + 31_000);
  await assert.rejects(unanswered, { message: "The new Meter did not answer the local MCP handshake." });
  assert.equal(plist(), installed);
  assert.ok(existsSync(stale));
  assert.deepEqual(readdirSync(join(m.home, ".codex-meter")), ["service"]);
  // The failed upgrade stopped the new agent and started the previous one again.
  assert.deepEqual(m.agent(), ["bootstrap " + domain + " " + m.plist, ...restarted, ...restarted]);

  // The handshake succeeds, but the checkout's configuration changes while the installer waits.
  const { promise: release, resolve: answer } = Promise.withResolvers();
  const late = createServer((request, response) => { release.then(() => response.end('{"serverInfo":{"name":"codex-meter"}}')); });
  await new Promise(resolve => late.listen(first.port, "127.0.0.1", resolve));
  t.after(() => late.close(() => {}));
  // The user removed the Meter connection after the first installation.
  writeFileSync(m.config, '[mcp_servers.other]\ncommand = "other"\n');
  const conflicting = install(label, options);
  await until(() => m.agent().length === 7);
  assert.equal(plist(), upgrade());
  writeFileSync(m.local, "# edited while installing\n");
  answer();
  await assert.rejects(conflicting, { message: "Configuration changed during installation" });
  assert.equal(plist(), installed);
  assert.equal(readFileSync(m.config, "utf8"), '[mcp_servers.other]\ncommand = "other"\n');
  assert.equal(readFileSync(m.local, "utf8"), "# edited while installing\n");
  assert.ok(existsSync(stale));
  assert.deepEqual(m.agent().slice(-2), restarted);
});

test("a failed first installation leaves the machine as it was, and the next one succeeds", async t => {
  const m = machine(t);
  const first = await meter(t);
  // The user's own configuration.
  mkdirSync(dirname(m.config), { recursive: true });
  writeFileSync(m.config, '[mcp_servers.other]\ncommand = "other"\n');
  // Only files count: the directories the installer created may stay, empty.
  const files = () => tree(m.home).filter(line => !line.endsWith("/"));
  const before = files();
  t.mock.timers.enable({ apis: ["Date"] });
  await new Promise(resolve => first.server.close(resolve));
  const unanswered = install(label, { ...m.options, freePort: async () => first.port });
  await until(() => m.agent().length === 1);
  assert.ok(existsSync(m.plist) && existsSync(m.service));
  t.mock.timers.setTime(Date.now() + 31_000);
  await assert.rejects(unanswered, { message: "The new Meter did not answer the local MCP handshake." });
  assert.deepEqual(files(), before);
  assert.deepEqual(m.agent(), ["bootstrap " + domain + " " + m.plist, "bootout --wait " + job]);
  assert.ok(!existsSync(join(m.work, "loaded")));
  const again = await meter(t);
  await install(label, { ...m.options, freePort: async () => again.port });
  assert.ok(existsSync(m.plist) && existsSync(m.service));
  assert.equal(m.agent().at(-1), "bootstrap " + domain + " " + m.plist);
});

test("an installation after the agent was booted out boots a new agent", async t => {
  const m = machine(t);
  const { port } = await meter(t);
  const options = { ...m.options, freePort: async () => port };
  await install(label, options);
  writeFileSync(join(m.service, "stale"), "");
  // The README has the user boot the agent out before updating.
  assert.equal(spawnSync(m.options.launchctl, ["bootout", job]).status, 0);
  const before = m.agent().length;
  await install(label, options);
  assert.deepEqual(m.agent().slice(before), ["bootstrap " + domain + " " + m.plist]);
  assert.ok(!existsSync(join(m.service, "stale")));
  assert.ok(existsSync(join(m.work, "loaded")));
});

test("installation without Codex or Node on the PATH changes nothing", async t => {
  for (const missing of ["codex", "node"]) {
    const m = machine(t);
    rmSync(join(m.work, missing));
    const before = tree(m.home);
    // which fails, and the installer passes its raw error on.
    await assert.rejects(install(label, { ...m.options, freePort: async () => 1 }), /Command failed/, missing);
    assert.deepEqual(tree(m.home), before, missing);
    assert.deepEqual(m.agent(), [], missing);
  }
});

test("installation without node_modules in the checkout changes nothing", async t => {
  const m = machine(t);
  // A forgotten npm ci: the copy fails before anything is applied, and the error is raw.
  rmSync(join(m.source, "node_modules"), { recursive: true });
  await assert.rejects(install(label, { ...m.options, freePort: async () => 1 }), { code: "ENOENT" });
  assert.deepEqual(tree(m.home).filter(line => !line.endsWith("/")), []);
  assert.deepEqual(m.agent(), []);
});
