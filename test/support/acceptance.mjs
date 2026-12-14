// Real acceptance lifecycle and append-only private evidence; assertions belong to the test cases.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { isIPv4 } from "node:net";
import os from "node:os";
import path from "node:path";
import JSON5 from "json5";
import { connect, waitJob } from "./mcp.mjs";

export const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
export const redact = (value) => JSON.parse(JSON.stringify(value, (key, v) => /password|token|authorization|secret|login_url/i.test(key) ? "[redacted]" : v));
export function required(name) {
  assert.ok(process.env[name], `${name} must be explicitly selected; see test/README.md`);
  return process.env[name];
}
export async function withRestoration(message, action, ...restore) {
  const errors = [];
  for (const step of [action, ...restore]) {
    try { await step(); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, message);
}

export function hashes(root) {
  return Object.fromEntries(fs.readdirSync(root, { recursive: true }).filter((f) => fs.statSync(path.join(root, f)).isFile())
    .sort().map((f) => [f, sha(fs.readFileSync(path.join(root, f)))]));
}
export function globalConfigs() {
  return Object.fromEntries([".codex/config.toml", ".config/opencode/opencode.json", ".config/opencode/opencode.jsonc"]
    .map((f) => [f, fs.existsSync(path.join(os.homedir(), f)) ? sha(fs.readFileSync(path.join(os.homedir(), f))) : null]));
}

export function claimBaselines(project, model, names, defer) {
  const state = path.join(fs.realpathSync(project), ".arkpilot");
  if (fs.existsSync(state)) assert.equal(fs.realpathSync(state), state, "Project state directory must not be redirected");
  assert.equal(typeof model, "string"); assert.ok(model.length > 0);
  const visual = path.join(state, "baselines", `${names.visual}@${model.replace(/[^\w.-]+/g, "_")}.png`);
  const quality = ["build", "diagnostics", "launch"].filter(kind => names[kind])
    .map(kind => path.join(state, "quality-baselines", names[kind] + ".json"));
  const files = [...quality, visual, visual + ".json"];
  for (const file of files) {
    const parent = path.dirname(file);
    if (fs.existsSync(parent)) assert.equal(fs.realpathSync(parent), parent, "Baseline directory must not be redirected");
    assert.equal(fs.lstatSync(file, { throwIfNoEntry: false }), undefined, `Refusing to overwrite ${file}`);
  }
  for (const file of files) defer(() => {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    const parent = path.dirname(file);
    assert.equal(fs.realpathSync(parent), parent, "Baseline directory changed; retain for inspection");
    assert.ok(stat.isFile() && !stat.isSymbolicLink(), `Not an owned baseline file: ${file}`);
    assert.equal(fs.realpathSync(file), file);
    fs.rmSync(file);
  });
  return { visual, files };
}

export async function isAppInstalled(call, target, bundle) {
  for (let offset = 0; offset !== null;) {
    const page = await call("device", { action: "app", operation: "list", target, offset, limit: 200 });
    assert.ok(Array.isArray(page.bundles));
    if (page.bundles.includes(bundle)) return true;
    assert.ok(page.next_offset === null || Number.isInteger(page.next_offset) && page.next_offset > offset);
    offset = page.next_offset;
  }
  return false;
}

export async function session(t, env = {}) {
  const base = required("E2E_DIR"); assert.ok(path.isAbsolute(base));
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const run = `${t.name.toLowerCase().replace(/[^a-z0-9-]/g, "_").slice(0, 24)}-${crypto.randomUUID()}`;
  const directory = path.join(base, run); fs.mkdirSync(directory, { mode: 0o700 });
  const trace = path.join(directory, "calls.jsonl");
  const receipt = (file, data) => fs.writeFileSync(path.join(directory, file), JSON.stringify(redact(data), null, 2), { flag: "wx", mode: 0o600 });
  const client = connect(env);
  const cleanup = [() => client.close()];
  const defer = (fn) => cleanup.push(fn);
  t.after(async () => {
    const errors = [];
    for (const fn of cleanup.reverse()) try { await fn(); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, "Acceptance cleanup failed");
  });
  t.diagnostic(`Private evidence: ${directory}`);
  let sequence = 0;
  const raw = async (tool, args = {}) => {
    const at = new Date().toISOString(), start = performance.now(), current = sequence++;
    try {
      const response = await client.call(tool, args);
      const images = response.content.filter((c) => c.type === "image").map((c, i) => {
        const bytes = Buffer.from(c.data, "base64"), file = `${current}-${i}.${c.mimeType === "image/png" ? "png" : "jpg"}`;
        fs.writeFileSync(path.join(directory, file), bytes, { flag: "wx", mode: 0o600 });
        return { file, bytes: bytes.length, sha256: sha(bytes) };
      });
      fs.appendFileSync(trace, JSON.stringify(redact({ sequence: current, at, ms: Math.round(performance.now() - start), tool, args, isError: response.isError, data: response.data, images })) + "\n", { mode: 0o600 });
      return { ...response, images };
    } catch (error) {
      try { fs.appendFileSync(trace, JSON.stringify(redact({ sequence: current, at, tool, args, failure: String(error) })) + "\n", { mode: 0o600 }); }
      catch (diagnostic) { throw new AggregateError([error, diagnostic], "Call and evidence recording failed"); }
      throw error;
    }
  };
  const call = async (tool, args = {}) => {
    const r = await raw(tool, args); assert.equal(r.isError, false, JSON.stringify(r.data)); return r.data;
  };
  const job = async (tool, args) => {
    const d = await waitJob(call, await call(tool, args)); assert.equal(d.status, "succeeded", JSON.stringify(d)); return d;
  };
  receipt("initialize.json", await client.initialize());
  receipt("tools.json", await client.request("tools/list"));
  const doctor = await call("doctor", { remote: false });
  assert.equal(doctor.server.build_id, JSON.parse(fs.readFileSync("dist/current.json", "utf8")).input_hash);
  return { client, call, raw, job, directory, run, receipt, defer };
}

export function checkDevice(kind, target, info) {
  assert.equal(info.target, target, "Select the exact HDC target, not a device alias");
  const emulator = /emulator/i.test(`${info.model} ${info.name}`);
  if (kind === "emulator") return assert.ok(info.emulator?.name && emulator, "Select the explicit running emulator");
  assert.ok(!info.emulator && !emulator && info.model, "Select a physical device");
  if (kind === "usb") return assert.ok(!target.includes(":"), "Select the USB physical device");
  assert.equal(kind, "tcp", "Select usb, tcp or emulator explicitly");
  const match = /^([\d.]+):(\d{1,5})$/.exec(target);
  assert.ok(match && isIPv4(match[1]) && !/^(?:0|127)\./.test(match[1]) && +match[2] > 0 && +match[2] <= 65535,
    "Select the network phone by its exact non-loopback IPv4:port");
}

export async function app(t, device = true, kind = process.env.E2E_DEVICE_KIND ?? "usb") {
  const target = device ? required("E2E_TARGET") : undefined, project = required("E2E_PROJECT");
  assert.ok(path.isAbsolute(project));
  const bundle = JSON5.parse(fs.readFileSync(path.join(project, "AppScope/app.json5"), "utf8")).app.bundleName;
  assert.match(bundle, /^com\.devecomcp\./, "Only a dedicated MCP test app may be mutated");
  const context = await session(t);
  const { call } = context, info = device ? await call("device", { action: "info", target }) : undefined;
  if (device) {
    checkDevice(kind, target, info);
    t.diagnostic(`Acceptance device: ${kind} ${info.model}`);
  }
  const ui = (args) => call("ui", { target, ...args });
  const visible = async (text) => assert.equal((await ui({ action: "assert", visible: { text, text_match: "exact" }, timeout_ms: 5000 })).passed, true);
  const launch = () => call("run", { action: "launch", project, target });
  const file = "entry/src/main/ets/pages/Index.ets";
  const lsp = (op, args = {}) => call("code", { action: "lsp", project, file, op, ...args });
  const installed = () => isAppInstalled(call, target, bundle);
  return { ...context, target, project, bundle, ui, visible, launch, file, lsp, info, installed };
}
