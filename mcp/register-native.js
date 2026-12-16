import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const [id, browser = "chrome"] = process.argv.slice(2);
const locations = {
  darwin: { chrome: "Library/Application Support/Google/Chrome", chromium: "Library/Application Support/Chromium" },
  linux: { chrome: ".config/google-chrome", chromium: ".config/chromium" },
};
if (!/^[a-p]{32}$/.test(id) || !["chrome", "chromium"].includes(browser) || !locations[process.platform]) {
  throw new Error("Usage on macOS/Linux: node mcp/register-native.js EXTENSION_ID [chrome|chromium]");
}

const name = "io.github.axisrow.codex_meter";
const dir = join(homedir(), locations[process.platform][browser], "NativeMessagingHosts");
mkdirSync(dir, { recursive: true, mode: 0o700 });
const executable = join(dir, name);
const manifest = { name, description: "Codex Meter local usage aggregates", path: executable,
  type: "stdio", allowed_origins: ["chrome-extension://" + id + "/"] };
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
// Chrome on macOS can start without the shell's Node.js search path.
writeFileSync(executable, "#!/bin/sh\nexec " + quote(process.execPath) + " " +
  quote(join(import.meta.dirname, "native.js")) + "\n", { mode: 0o700, flag: "wx" });
writeFileSync(executable + ".json", JSON.stringify(manifest, null, 2), { mode: 0o600, flag: "wx" });
console.log("Registered " + executable + ".json");
