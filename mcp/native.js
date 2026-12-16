import { endianness } from "node:os";
import { z } from "zod";
import { saveBrowserReport } from "./store.js";

const tokens = z.int().nonnegative();
const snapshot = z.strictObject({
  type: z.literal("usage"),
  scope: z.string().regex(/^[0-9a-f]{64}$/),
  observedAt: z.iso.datetime(),
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  days: z.array(z.strictObject({ date: z.iso.date(), tokens })).max(3660),
  models: z.array(z.strictObject({ model: z.string().regex(/^[\w.:-]{1,128}$/), tokens })).max(500),
});

// Chrome starts a new process per sendNativeMessage and waits for one reply.
async function receive() {
  let input = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    input = Buffer.concat([input, chunk]);
    if (input.length < 4) continue;
    const length = input["readUInt32" + endianness()](0);
    if (!length || length > 1024 * 1024 || input.length > length + 4) break;
    if (input.length === length + 4) return JSON.parse(input.toString("utf8", 4));
  }
  throw new Error("Invalid native message");
}

let ok = false;
try {
  const message = await receive();
  if (message.type !== "ping") {
    const { type, scope, ...report } = snapshot.parse(message);
    const at = Date.parse(report.observedAt);
    if (at > Date.now() || report.startDate >= report.endDate) throw new Error("Invalid time");
    saveBrowserReport(scope, at, report);
  }
  ok = true;
} catch {
  // Do not echo malformed reports or local errors to the browser.
}
const data = Buffer.from(JSON.stringify({ ok }));
const header = Buffer.alloc(4);
header["writeUInt32" + endianness()](data.length);
process.stdout.write(Buffer.concat([header, data]));
