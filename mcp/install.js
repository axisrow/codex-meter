import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const label = "io.github.axisrow.codex-meter";
const root = import.meta.dirname;
const read = file => existsSync(file) ? readFileSync(file, "utf8") : null;
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

// Every definition of mcp_servers.codex-meter outside the table header at `start`, which the
// installer replaces: a sub-table, another form of the header, dotted keys or an inline table.
// TOML forbids defining a table twice, and a sub-table is custom configuration that would stay.
function otherDefinition(lines, start) {
  // The bare or quoted parts of a dotted key. A quoted part is taken whole, whatever it holds.
  const parts = text => (text.match(/"[^"]*"|'[^']*'|[^.\s"#=]+/g) ?? [])
    .map(part => part.replace(/^["']|["']$/g, ""));
  const isMeter = path => path[0] === "mcp_servers" && path[1] === "codex-meter";
  let table = [];
  let replaced = false;
  for (const [index, line] of lines.entries()) {
    const text = line.trim();
    if (!text || text.startsWith("#")) continue;
    const header = /^\[+\s*(.*?)\s*\]+/.exec(text);
    if (header) {
      table = parts(header[1]);
      replaced = index === start;
      if (!replaced && isMeter(table)) return true;
      continue;
    }
    // The keys of the replaced section are checked against the allowed ones by the caller.
    if (replaced) continue;
    const key = parts(text.slice(0, text.indexOf("=")));
    if (isMeter([...table, ...key])) return true;
    // An inline mcp_servers table at the root may hold the Meter after other servers.
    if (!table.length && key.length === 1 && key[0] === "mcp_servers" &&
        /[{,]\s*(?:codex-meter|"codex-meter"|'codex-meter')\s*[.=]/.test(text)) return true;
  }
  return false;
}

export function meterConfig(source, connection) {
  const section = "[mcp_servers.codex-meter]";
  const lines = source.split("\n");
  const start = lines.findIndex(line => /^\s*\[\s*mcp_servers\s*\.\s*(?:codex-meter|"codex-meter"|'codex-meter')\s*\]\s*(?:#.*)?$/.test(line));
  if (otherDefinition(lines, start)) throw new Error("Custom codex-meter configuration found. Refusing to overwrite it.");
  if (start < 0 && !connection) return source;
  const replacement = connection ? [section, 'url = "http://127.0.0.1:' + connection.port + '/mcp"',
    "http_headers_helper = " + JSON.stringify("/bin/cat " + quote(connection.headers))] : [];
  if (start < 0) return source.trimEnd() + (source.trim() ? "\n\n" : "") + replacement.join("\n") + "\n";
  let end = start + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end++;
  const previous = lines.slice(start + 1, end);
  if (previous.some(line => !/^\s*(?:$|#|(?:command|args|cwd|env_vars|url|http_headers_helper)\s*=)/.test(line))) {
    throw new Error("Custom codex-meter configuration found. Refusing to overwrite it.");
  }
  lines.splice(start, end - start, ...replacement, ...previous.filter(line => /^\s*(?:$|#)/.test(line)));
  return lines.join("\n");
}

export function serviceEnv(env, node, codex, profile) {
  const result = { CODEX_HOME: profile, PATH: [dirname(node), dirname(codex), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":") };
  for (const [key, value] of Object.entries(env)) {
    if (/^(https?|all|no)_proxy$/i.test(key) && value) result[key] = value;
  }
  return result;
}

async function unusedPort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  return port;
}

async function ready(port, headers) {
  const until = Date.now() + 30_000;
  do {
    const handshake = await fetch("http://127.0.0.1:" + port + "/mcp", {
      method: "POST", headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
        protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "meter-install", version: "1" },
      } }),
      signal: AbortSignal.timeout(5000), redirect: "error",
    }).then(response => response.ok && response.text()).catch(() => null);
    if (handshake && handshake.includes('"codex-meter"')) return;
    await wait(300);
  } while (Date.now() < until);
  throw new Error("The new Meter did not answer the local MCP handshake.");
}

function replace(file, content) {
  if (content == null) return rmSync(file, { force: true });
  const temp = file + "." + process.pid + ".tmp";
  writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
  renameSync(temp, file);
}

export async function install(agent = label, {
  // Everything the installer touches outside its own files, replaceable in tests.
  platform = process.platform, home = homedir(), env = process.env, source = root, freePort = unusedPort,
  which = "/usr/bin/which", plutil = "/usr/bin/plutil", launchctl = "/bin/launchctl",
} = {}) {
  if (platform !== "darwin") throw new Error("LaunchAgents require macOS. Use server.js for standalone stdio.");
  const base = join(home, ".codex-meter");
  const profile = resolve(env.CODEX_HOME || join(home, ".codex"));
  const service = join(base, "service");
  const plist = join(home, "Library/LaunchAgents", agent + ".plist");
  const global = join(profile, "config.toml");
  const local = resolve(source, "../.codex/config.toml");
  const settings = join(service, "service.json");
  const auth = join(service, "headers.json");
  const existing = JSON.parse(read(settings));
  if (existing && existing.env.CODEX_HOME !== profile) throw new Error("Meter already serves another Codex profile.");
  if (!existing && (existsSync(plist) || existsSync(service))) throw new Error("Unmanaged Meter installation found.");
  const find = name => execFileSync(which, [name], { encoding: "utf8" }).trim();
  const codex = find("codex");
  const candidate = find("node");
  const node = realpathSync(candidate) === realpathSync(process.execPath) ? candidate : process.execPath;
  const launchEnv = serviceEnv(env, node, codex, profile);
  const port = existing?.port ?? await freePort();
  const headers = JSON.parse(read(auth)) ?? { Authorization: "Bearer " + randomBytes(32).toString("hex") };
  const manifest = execFileSync(plutil, ["-convert", "xml1", "-o", "-", "--", "-"], {
    encoding: "utf8",
    input: JSON.stringify({ Label: agent, ProgramArguments: [node, join(service, "server.js"), "--http"],
      EnvironmentVariables: { HOME: home }, KeepAlive: true, ThrottleInterval: 10 }),
  });
  const originals = new Map([[plist, read(plist)], [global, read(global)]]);
  if (local !== global && existsSync(local)) originals.set(local, read(local));
  const changes = new Map([[plist, manifest], [global, meterConfig(originals.get(global) ?? "", { port, headers: auth })]]);
  if (originals.has(local) && local !== global) changes.set(local, meterConfig(originals.get(local)));
  const written = [];
  function apply(file) {
    const before = originals.get(file);
    if (changes.get(file) === before) return;
    if (read(file) !== before) throw new Error("Configuration changed during installation");
    replace(file, changes.get(file));
    written.push(file);
  }
  const domain = "gui/" + process.getuid();
  const job = domain + "/" + agent;
  const loaded = () => spawnSync(launchctl, ["print", job], { stdio: "ignore" }).status === 0;
  const launch = (...args) => execFileSync(launchctl, args, { timeout: 20_000 });
  const running = loaded();
  if (running && !existing) throw new Error("LaunchAgent label in use.");
  for (const dir of [base, profile, dirname(plist)]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(join(base, "install-"));
  const next = join(stage, "new");
  const backup = join(stage, "old");
  try {
    mkdirSync(next, { mode: 0o700 });
    for (const file of ["package.json", "node_modules", "budget.js", "codex.js", "collector.js", "hook.js", "server.js", "store.js"]) {
      cpSync(join(source, file), join(next, file), { recursive: true });
    }
    replace(join(next, "service.json"), JSON.stringify({ port, codex, env: launchEnv }));
    replace(join(next, "headers.json"), JSON.stringify(headers));
    replace(join(next, "profile"), profile + "\n");
    // bootout is asynchronous by default; reusing the label too soon fails with EIO.
    if (running) launch("bootout", "--wait", job);
    try {
      if (existing) renameSync(service, backup);
      renameSync(next, service);
      apply(plist);
      launch("bootstrap", domain, plist);
      await ready(port, headers);
      apply(global);
      if (changes.has(local) && local !== global) apply(local);
    } catch (error) {
      if (loaded()) launch("bootout", "--wait", job);
      for (const file of written) {
        if (read(file) === changes.get(file)) replace(file, originals.get(file));
      }
      if (!existsSync(next)) renameSync(service, next);
      if (existsSync(backup)) renameSync(backup, service);
      if (running) launch("bootstrap", domain, plist);
      throw error;
    }
    rmSync(backup, { recursive: true, force: true });
  } finally {
    if (!existsSync(backup)) rmSync(stage, { recursive: true, force: true });
  }
  console.log("Codex Meter ready on 127.0.0.1:" + port);
}

if (import.meta.main ?? import.meta.filename === process.argv[1]) await install();
