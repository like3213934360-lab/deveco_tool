import { temporaryDirectory } from "../support/workspace.mjs";
// Cloud flows against local mocks (no real account is touched): browser login callback,
// AppGallery Connect certificate / device / profile management, token refresh and error mapping.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { once } from "node:events";
import path from "node:path";
import { after, before, test } from "node:test";
import { connect } from "../support/mcp.mjs";

const work = temporaryDirectory("deveco-cloud-");
process.on("exit", () => { try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* Windows: file still locked */ } }); // tests leave nothing behind
const UDID = "A".repeat(32) + "0123456789ABCDEF0123456789ABCDEF";
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const JWT = `${b64({ alg: "none" })}.${b64({ userId: "u42", userName: "mock", exp: Math.floor(Date.now() / 1000) + 86400 })}.sig`;

// ------------------------------- mock services -------------------------------
const agc = { certs: [], devices: [], profiles: [], files: new Map(), calls: [], fail401: 0, deviceLimit: false, refreshes: 0 };
let server, base, client;
// Exercise pre-request refresh on the isolated mock client, without waiting 30 minutes.
const clock = path.join(work, "clock");
let offset = 0;
const ageSession = () => fs.writeFileSync(clock, String(offset += 31 * 60000));

function handle(req, res, body) {
  const url = new URL(req.url, base);
  const json = (data, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
  const ok = (extra = {}) => json({ ret: { code: 0 }, ...extra });
  // login portal
  if (url.pathname === "/authrouter/auth/api/temptoken/check") {
    agc.loginChecks ??= [];
    agc.loginChecks.push(Object.fromEntries(url.searchParams));
    if (url.searchParams.get("tempToken") === "tmp-delayed") { agc.delayedLogin = res; return; }
    return res.end(url.searchParams.get("tempToken") === "tmp-ok" ? JWT : "bad");
  }
  if (url.pathname === "/authrouter/auth/api/jwToken/check") {
    if (agc.badSessionReply) return res.end("unreadable-session-data");
    if (req.headers.refresh === "true") { agc.refreshes++; if (agc.delayRefresh) { agc.pendingRefresh = () => json({ status: true, userInfo: { accessToken: `acc-${agc.refreshes}` } }); return; } }
    return json(req.headers.jwttoken === JWT ? { status: true, userInfo: { accessToken: `acc-${agc.refreshes}`, nationalCode: agc.country } } : { status: false });
  }
  if (url.pathname.startsWith("/file/")) return res.end(agc.files.get(url.pathname.slice(6)));
  // AGC: every call must carry the account headers
  if (url.pathname === "/codeGenie/bigSearch") {
    agc.searches = (agc.searches ?? 0) + 1;
    return json(agc.searchResponse ?? {error_code:4016});
  }
  agc.calls.push(`${req.method} ${url.pathname}`);
  if (req.headers.uid !== "u42" || !req.headers.oauth2token) return json({}, 401);
  if (url.pathname === agc.rejectWrite) return json({}, 401);
  if (agc.fail401 > 0) { agc.fail401--; return json({}, 401); }
  const data = body ? JSON.parse(body) : {};
  const file = (name, content) => { agc.files.set(name, content); return { newUrl: `${base}/file/${name}`, sha256: crypto.createHash("sha256").update(content).digest("hex") }; };
  switch (`${req.method} ${url.pathname}`) {
    case "GET /api/ups/user-permission-service/v1/user-team-list":
      if (agc.holdTeams) { agc.pendingTeam = res; return; }
      return agc.teamFailure ? json(agc.teamFailure.body, agc.teamFailure.status) : json({ teams: agc.teams ?? [{ id: 7, name: "Team", userType: 1 }] });
    case "POST /api/cps/harmony-cert-manage/v1/cert/list": return ok({ certList: agc.certs });
    case "POST /api/cps/harmony-cert-manage/v1/cert/add": {
      assert.match(data.csr, /BEGIN NEW CERTIFICATE REQUEST|CSR/);
      const id = `c${agc.certs.length + 1}`;
      agc.certs.push({ id, certName: data.certName, certType: Number(data.certType), certObjectId: `obj-${id}` });
      agc.files.set(`obj-${id}`, `CERT ${data.certName}`);
      return ok();
    }
    case "DELETE /api/cps/harmony-cert-manage/v1/cert/delete":
      agc.certs = agc.certs.filter((c) => !data.certIds.includes(c.id));
      return ok();
    case "GET /api/cps/device-manage/v1/device/list": return ok({ list: agc.devices, totalCount: agc.devices.length });
    case "POST /api/cps/device-manage/v1/device/add":
      if (agc.deviceLimit) return json({ ret: { code: 205389859, msg: "device number exceeds limit" } });
      agc.devices.push({ id: `d${agc.devices.length + 1}`, udid: data.udid, deviceName: data.deviceName, deviceType: data.deviceType });
      return ok();
    case "POST /api/cps/provision-manage/v1/ide/test/provision/add":
    case "POST /api/cps/provision-manage/v1/ide/real/provision/add": {
      const id = `p${agc.profiles.length + 1}`;
      agc.profiles.push({ id, ...data, kind: url.pathname.includes("/test/") ? "debug" : "release" });
      agc.files.set(`prov-${id}`, `PROFILE ${data.packageName}`);
      // Real AGC answers the IDE endpoint with the file URL only (no profile id).
      return ok({ provisionFileUrl: `prov-${id}` });
    }
    case "DELETE /api/cps/provision-manage/v1/provision/delete":
      agc.profiles = agc.profiles.filter((p) => p.id !== url.searchParams.get("id"));
      return ok();
    case "POST /api/amis/app-manage/v1/objects/url/reapply": return json({ urlsInfo: [file(data.sourceUrls, agc.files.get(data.sourceUrls))] });
  }
  return json({ ret: { code: 1, msg: `unmocked ${req.method} ${url.pathname}` } });
}

/** Fake DevEco layout: only an hdc script that reports one phone. */
function fakeStudio() {
  const studio = path.join(work, "studio");
  const tc = path.join(studio, "Contents/sdk/default/openharmony/toolchains");
  fs.mkdirSync(tc, { recursive: true });
  fs.writeFileSync(path.join(tc, "hdc"), `#!/bin/sh
case "$*" in
  "list targets") echo FAKEPHONE ;;
  *"bm get -u"*"const.product.devicetype"*) echo "udid of current device is :"; echo "${UDID}"; echo phone ;;
esac
`, { mode: 0o755 });
  return studio;
}

before(async () => {
  server = http.createServer((req, res) => { let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => handle(req, res, body)); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  const config = path.join(work, "config.json");
  fs.writeFileSync(config, JSON.stringify({ studio: fakeStudio() }));
  const timer = path.join(work, "time.cjs");
  fs.writeFileSync(clock, "0");
  fs.writeFileSync(timer, `const now = Date.now, fs = require("node:fs"); Date.now = () => now() + Number(fs.readFileSync(${JSON.stringify(clock)}, "utf8"));`);
  client = connect({ NODE_OPTIONS: `--require=${JSON.stringify(timer)}`, DEVECO_STATE_DIR: path.join(work, "state"), DEVECO_CONFIG: config, DEVECO_AGC_URL: base, DEVECO_LOGIN_URL: base });
  await client.initialize();
});
after(async () => { await client?.close(); server?.close(); });

const call = async (tool, args) => {
  const r = await client.call(tool, args);
  assert.equal(r.isError, false, `${tool} ${JSON.stringify(args)} -> ${JSON.stringify(r.data).slice(0, 600)}`);
  return r.data;
};
const waitLogin = async (provider) => {
  for (let i = 0; i < 50; i++) {
    const s = await call("auth", { action: "status", provider });
    if (!s.login_pending && (s.logged_in || s.error)) return s;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("login did not finish");
};

// The fake hdc is a shell script; Windows only runs hdc.exe, so device-dependent parts are POSIX-only.
const posix = process.platform !== "win32";

// ------------------------------------ tests ------------------------------------
test("a missing or failed browser opener ends the login without exposing the callback or switching modes", { skip: !posix }, async () => {
  const dir = fs.mkdtempSync(path.join(work, "opener-"));
  const file = path.join(dir, process.platform === "darwin" ? "open" : "xdg-open");
  const c = connect({ PATH: dir, DEVECO_STATE_DIR: path.join(dir, "state"), DEVECO_CONFIG: undefined, DEVECO_LOGIN_URL: base });
  const provider = "developer";
  try {
    await c.initialize();
    for (const missing of [true, false]) {
      if (!missing) fs.writeFileSync(file, '#!/bin/sh\necho "private-url:$1" >&2\nexit 7\n', { mode: 0o700 });
      const result = await c.call("auth", { action: "login", provider, open_browser: true });
      assert.equal(result.isError, true);
      assert.equal(result.data.error.code, "BROWSER_OPEN_FAILED");
      assert.doesNotMatch(JSON.stringify(result.data), /private-url|login_url|appid=|[?&]code=/);
      const status = await c.call("auth", { action: "status", provider });
      assert.equal(status.data.logged_in, false);
      assert.equal(status.data.login_pending, undefined);
    }
    const manual = await c.call("auth", { action: "login", provider, open_browser: false });
    assert.equal(manual.data.browser, "manual");
    assert.equal(manual.data.pending, true);
    assert.equal((await c.call("auth", { action: "login", provider, open_browser: true })).data.error.code, "CONFLICT");
    assert.equal((await c.call("auth", { action: "logout", provider })).data.logged_in, false);
  } finally { await c.close(); }
});

test("browser login: forged callbacks are rejected, cancel and success are handled", async () => {
  const started = await call("auth", { action: "login", provider: "developer", open_browser: false });
  assert.equal(started.pending, true);
  const url = new URL(started.login_url);
  assert.equal(url.origin, base);
  const callback = `http://127.0.0.1:${url.searchParams.get("port")}/callback`;
  const code = url.searchParams.get("code");
  // Wrong nonce and a foreign site are refused; the login stays pending.
  assert.equal((await fetch(`${callback}?code=wrong&tempToken=tmp-ok`)).status, 400);
  assert.equal((await fetch(`${callback}?code=${code}&tempToken=tmp-ok&siteId=5`)).status, 400);
  assert.equal((await call("auth", { action: "login", provider: "developer", open_browser: false })).login_url, started.login_url, "second login reuses the pending one");
  // Real callback (POST form, like the portal).
  const done = await fetch(callback, { method: "POST", body: new URLSearchParams({ code, tempToken: "tmp-ok", siteId: "1" }) });
  assert.equal(done.status, 200);
  const status = await waitLogin("developer");
  assert.equal(status.logged_in, true, JSON.stringify(status));
  assert.equal(status.user, "mock");

  // Cancelled in the browser: not logged in, error reported.
  const other = await call("auth", { action: "login", provider: "codegenie", open_browser: false });
  const u2 = new URL(other.login_url);
  await fetch(`http://127.0.0.1:${u2.searchParams.get("port")}/callback?code=${u2.searchParams.get("code")}&quit=true`);
  const cancelled = await waitLogin("codegenie");
  assert.equal(cancelled.logged_in, false);
  assert.match(cancelled.error, /cancel/i);
});

test("both login providers support cn/global with region-matched callbacks", async () => {
  for (const provider of ["developer", "codegenie"]) {
    for (const region of ["global", "cn"]) {
      await call("auth", { action: "logout", provider });
      const started = await call("auth", { action: "login", provider, region, open_browser: false });
      assert.equal(started.region, region);
      const url = new URL(started.login_url), appid = provider === "developer" ? "1009" : "1008";
      assert.equal(url.searchParams.get("appid"), appid);
      const callback = `http://127.0.0.1:${url.searchParams.get("port")}/callback`;
      const code = url.searchParams.get("code"), siteId = region === "cn" ? "1" : "5";
      assert.equal((await fetch(callback, { method: "POST", body: new URLSearchParams({ code, tempToken: "tmp-ok", siteId: region === "cn" ? "5" : "1" }) })).status, 400);
      assert.equal((await fetch(callback, { method: "POST", body: new URLSearchParams({ code, tempToken: "tmp-ok", siteId }) })).status, 200);
      const status = await waitLogin(provider);
      assert.equal(status.logged_in, true); assert.equal(status.region, region);
      assert.equal(agc.loginChecks.at(-1).appid, appid);
      assert.equal(agc.loginChecks.at(-1).site, region === "cn" ? "CN" : "SG");
    }
  }
});

test("cloud knowledge rejects expired sessions once and refuses local filters before dispatch", async () => {
  const args = { action:"search", source:"cloud", query:"router" };
  const before = agc.refreshes;
  for (const filter of [{match:"any_term"}, {kind:"rules"}, {offset:0}, {limit:3}]) {
    assert.equal((await client.call("knowledge", {...args, ...filter})).data.error.code, "INVALID_INPUT");
    assert.equal(agc.searches, undefined);
  }
  assert.equal((await client.call("knowledge", args)).data.error.code, "AUTH_REQUIRED");
  assert.equal(agc.searches, 1); assert.equal(agc.refreshes, before);
});

test("cloud knowledge rejects empty, incomplete and duplicate sections without replaying", async () => {
  const section = "[1]网页标题：Navigation|||网页时间：|||网页分类：|||网页内容：A short paragraph\n";
  const args = { action:"search", source:"cloud", query:"router" };
  try {
    for (const content of ["", "unexpected", section + "[2]网页标题：truncated", section + section, section]) {
      agc.searchResponse = { code:200, body:{ answer:{ prompt:"【检索信息】：\n" + content } } };
      const before = agc.searches;
      const result = await client.call("knowledge", args);
      assert.equal(agc.searches, before + 1);
      if (content === section) assert.equal(result.data.sources[0].origin, "unverified");
      else assert.equal(result.data.error.code, "HTTP_ERROR");
    }
  } finally { delete agc.searchResponse; }
});

test("regional login verifies the account market and keeps the callback site for exchange and refresh", async () => {
  const provider = "developer";
  const begin = async (region) => {
    await call("auth", { action: "logout", provider });
    const url = new URL((await call("auth", { action: "login", provider, region, open_browser: false })).login_url);
    return (siteId) => fetch(`http://127.0.0.1:${url.searchParams.get("port")}/callback`, {
      method: "POST", body: new URLSearchParams({ code: url.searchParams.get("code"), tempToken: "tmp-ok", ...(siteId && { siteId }) }),
    });
  };
  try {
    for (const [region, site, country] of [["hk", "5", "SG"], ["mo", "1", "CN"]]) {
      const finish = await begin(region);
      const conflict = await client.call("auth", { action: "login", provider, region: "cn", open_browser: false });
      assert.equal(conflict.data.error.code, "CONFLICT");
      for (const invalid of [undefined, "99", "constructor"]) assert.equal((await finish(invalid)).status, 400);
      agc.country = region.toUpperCase();
      assert.equal((await finish(site)).status, 200);
      assert.equal((await waitLogin(provider)).region, region);
      assert.equal(agc.loginChecks.at(-1).site, country);
      const before = agc.refreshes;
      ageSession();
      await call("sign", { action: "certificates" });
      assert.equal(agc.refreshes, before + 1);
      agc.country = "CN";
      ageSession();
      assert.equal((await client.call("sign", { action: "certificates" })).data.error.code, "AUTH_REQUIRED");
    }
    for (const country of [undefined, "MO"]) {
      agc.country = country;
      const finish = await begin("hk");
      await finish("5");
      const rejected = await waitLogin(provider);
      assert.equal(rejected.logged_in, false);
      assert.match(rejected.error, /region/);
    }
    agc.country = "HK";
    const finish = await begin("global");
    await finish("5");
    assert.equal((await waitLogin(provider)).region, "hk");
  } finally {
    delete agc.country;
    const finish = await begin("cn");
    await finish("1");
    assert.equal((await waitLogin(provider)).logged_in, true);
  }
});

test("fresh login is pending despite old credentials, failures can retry immediately", async () => {
  assert.equal((await call("auth", { action: "status", provider: "developer" })).logged_in, true);
  const started = await call("auth", { action: "login", provider: "developer", open_browser: false });
  const pending = await call("auth", { action: "status", provider: "developer" });
  assert.equal(pending.logged_in, true); assert.equal(pending.login_pending, true);
  const url = new URL(started.login_url);
  const response = await fetch(`http://127.0.0.1:${url.searchParams.get("port")}/callback`, {
    method: "POST", body: new URLSearchParams({ code: url.searchParams.get("code"), tempToken: "invalid", siteId: "1" }),
  });
  assert.doesNotMatch(await response.text(), /登录成功/);
  const failed = await waitLogin("developer");
  assert.equal(failed.login_pending, false); assert.equal(failed.logged_in, true);
  assert.match(failed.error, /invalid session/);
  const retry = await call("auth", { action: "login", provider: "developer", open_browser: false });
  assert.notEqual(retry.login_url, started.login_url);
  const next = new URL(retry.login_url);
  await fetch(`http://127.0.0.1:${next.searchParams.get("port")}/callback`, {
    method: "POST", body: new URLSearchParams({ code: next.searchParams.get("code"), tempToken: "tmp-ok", siteId: "1" }),
  });
  assert.equal((await waitLogin("developer")).logged_in, true);
});

test("logout aborts an in-flight token exchange and cannot restore credentials later", async () => {
  await call("auth", { action: "logout", provider: "codegenie" });
  const started = await call("auth", { action: "login", provider: "codegenie", open_browser: false });
  const url = new URL(started.login_url);
  await fetch(`http://127.0.0.1:${url.searchParams.get("port")}/callback`, {
    method: "POST", body: new URLSearchParams({ code: url.searchParams.get("code"), tempToken: "tmp-delayed", siteId: "1" }),
  });
  for (let i = 0; !agc.delayedLogin && i < 50; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(agc.delayedLogin, "the real HTTP token request reached the mock portal");
  await call("auth", { action: "logout", provider: "codegenie" });
  agc.delayedLogin.end(JWT);
  assert.equal((await call("auth", { action: "status", provider: "codegenie" })).logged_in, false);
  assert.equal((await client.call("knowledge", { action: "search", query: "x", source: "cloud" })).data.error.code, "AUTH_REQUIRED");
  await assert.rejects(fetch(`http://127.0.0.1:${url.searchParams.get("port")}/callback`));
  const next = await call("auth", { action: "login", provider: "codegenie", open_browser: false });
  assert.notEqual(next.login_url, started.login_url);
  assert.equal((await call("auth", { action: "status", provider: "codegenie" })).login_pending, true);
  await call("auth", { action: "logout", provider: "codegenie" });
});

test("a malformed session response fails without exposing the payload or replacing credentials", async () => {
  ageSession();
  agc.badSessionReply = true;
  try {
    const reply = await client.call("sign", { action: "certificates" });
    assert.equal(reply.data.error.code, "AUTH_SERVICE_FAILED");
    assert.doesNotMatch(JSON.stringify(reply.data), /unreadable-session-data/);
  } finally { delete agc.badSessionReply; }
  assert.deepEqual((await call("sign", { action: "certificates" })).certificates, []);
});

test("AGC rejection stops on the first read, without refreshing and replaying", async () => {
  assert.deepEqual((await call("auth", { action: "teams" })).teams, [{ id: "7", name: "Te****", role: 1 }]);
  for (const action of ["certificates", "devices"]) {
    agc.fail401 = 1;
    const before = agc.refreshes, count = agc.calls.length;
    assert.equal((await client.call("sign", { action })).data.error.code, "AUTH_REQUIRED");
    assert.equal(agc.refreshes, before); assert.equal(agc.calls.length, count + 1);
  }
});

test("cancelling a team lookup closes both direct and pre-signing requests before any write", async () => {
  for (const [tool, args] of [
    ["auth", { action: "teams" }],
    ["sign", { action: "delete_certificate", id: "never-delete" }],
  ]) {
    const before = agc.calls.length;
    agc.holdTeams = true;
    try {
      // The test client sends notifications/cancelled when the call times out.
      await assert.rejects(client.call(tool, args, 750), /tools.call timed out/);
      assert.ok(agc.pendingTeam);
      if (!agc.pendingTeam.destroyed) await once(agc.pendingTeam, "close", { signal: AbortSignal.timeout(1500) });
      assert.deepEqual(agc.calls.slice(before), ["GET /api/ups/user-permission-service/v1/user-team-list"]);
    } finally {
      agc.holdTeams = false;
      agc.pendingTeam?.destroy();
      delete agc.pendingTeam;
    }
  }
});

test("team display names are masked while IDs and roles remain available for selection", async () => {
  const names = ['李四', '李寅生', 'Alice', 'A', '', '😀明'];
  agc.teams = names.map((name, i) => ({ id: 100 + i, name, userType: i % 2 + 1 }));
  try {
    assert.deepEqual((await call("auth", { action: "teams" })).teams, [
      { id: '100', name: '李****', role: 1 }, { id: '101', name: '李****', role: 2 },
      { id: '102', name: 'Al****', role: 1 }, { id: '103', name: 'A****', role: 2 },
      { id: '104', name: '', role: 1 }, { id: '105', name: '😀****', role: 2 },
    ]);
  } finally { agc.teams = undefined; }
});

test("register_device is idempotent and maps the device type", { skip: !posix && "fake hdc is a shell script" }, async () => {
  const first = await call("sign", { action: "register_device" });
  assert.equal(first.registered, true);
  assert.equal(first.udid, UDID);
  assert.equal(agc.devices[0].deviceType, "4");
  const again = await call("sign", { action: "register_device" });
  assert.equal(again.already, true);
  assert.equal(agc.devices.length, 1);
  assert.equal((await call("sign", { action: "devices" })).devices.length, 1);
});

test("an unauthorized certificate write is never sent again after a token refresh", async () => {
  const csr = path.join(work, "rejected.csr"), out = path.join(work, "rejected.cer");
  fs.writeFileSync(csr, "MOCK CSR");
  const before = agc.refreshes, start = agc.calls.length;
  agc.rejectWrite = "/api/cps/harmony-cert-manage/v1/cert/add";
  try {
    const result = await client.call("sign", { action: "certificate_create", csr, name: "rejected", out });
    assert.equal(result.data.error.code, "AUTH_REQUIRED");
    assert.equal(agc.refreshes, before);
    assert.equal(agc.calls.slice(start).filter(call => call === "POST " + agc.rejectWrite).length, 1);
    assert.equal(fs.existsSync(out), false);
  } finally { delete agc.rejectWrite; }
});

test("itemized chain: certificate_create -> profile_create (debug/release) -> profile_delete -> delete_certificate", async () => {
  const dir = path.join(work, "material");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "k.csr"), "-----BEGIN NEW CERTIFICATE REQUEST-----\nMOCK\n-----END NEW CERTIFICATE REQUEST-----\n");
  if (!agc.devices.length) agc.devices.push({ id: "d1", udid: UDID, deviceName: "seeded", deviceType: "4" }); // Windows: register_device skipped
  const cert = await call("sign", { action: "certificate_create", csr: path.join(dir, "k.csr"), name: "mcp-test", out: path.join(dir, "k.cer") });
  assert.equal(cert.type, "debug");
  assert.equal(fs.readFileSync(cert.file, "utf8"), "CERT mcp-test");
  const previous = agc.calls.length;
  const duplicate = await client.call("sign", { action: "certificate_create", csr: path.join(dir, "k.csr"), name: "mcp-test", out: path.join(dir, "duplicate.cer") });
  assert.equal(duplicate.data.error.code, "CONFLICT");
  assert.ok(!agc.calls.slice(previous).some(route => route.endsWith("/cert/add")));
  assert.equal(fs.existsSync(path.join(dir, "duplicate.cer")), false);
  // Existing output files are never overwritten.
  const conflict = await client.call("sign", { action: "certificate_create", csr: path.join(dir, "k.csr"), name: "mcp-test2", out: path.join(dir, "k.cer") });
  assert.equal(conflict.data.error.code, "CONFLICT");

  const debug = await call("sign", { action: "profile_create", id: cert.certificate, bundle: "com.example.mock", out: path.join(dir, "d.p7b") });
  assert.equal(debug.devices, 1);
  assert.equal(fs.readFileSync(debug.file, "utf8"), "PROFILE com.example.mock");
  assert.deepEqual(agc.profiles.at(-1).deviceList, ["d1"]);
  const release = await call("sign", { action: "profile_create", id: cert.certificate, bundle: "com.example.mock", type: "release", out: path.join(dir, "r.p7b") });
  assert.equal(agc.profiles.at(-1).kind, "release");
  assert.equal(agc.profiles.at(-1).deviceList, undefined, "release profiles are not bound to devices");

  assert.equal(debug.profile, undefined, "no profile id is invented (AGC returns none)");
  assert.equal((await client.call("sign", { action: "profile_delete", id: "p1" })).data.error.code, "INVALID_INPUT", "non-numeric ids are refused");
  await call("sign", { action: "delete_certificate", id: cert.certificate });
  assert.equal(agc.certs.length, 0);
  // Deleting a certificate that does not exist is NOT_FOUND (AGC itself would answer success).
  assert.equal((await client.call("sign", { action: "delete_certificate", id: cert.certificate })).data.error.code, "NOT_FOUND");
  // Missing CSR file: NOT_FOUND with a hint, not an internal error.
  const noCsr = await client.call("sign", { action: "certificate_create", csr: path.join(dir, "missing.csr"), name: "x", out: path.join(dir, "x.cer") });
  assert.equal(noCsr.data.error.code, "NOT_FOUND");
});

test("several developer teams: AGC writes need an explicit team, reads default to the personal one", async () => {
  agc.teams = [{ id: 7, name: "Team", userType: 1 }, { id: 8, name: "Company", userType: 2 }];
  try {
    const r = await client.call("sign", { action: "certificate_create", csr: "/x.csr", name: "x", out: path.join(work, "t.cer") });
    assert.equal(r.data.error.code, "TEAM_AMBIGUOUS");
    assert.deepEqual(r.data.error.details.teams.map((t) => t.id), ["7", "8"]);
    assert.match(r.data.error.hint, /ask the user/);
    assert.ok(Array.isArray((await call("sign", { action: "certificates" })).certificates), "reads still work");
  } finally { agc.teams = undefined; }
});

test("AGC rejections carry a code and an actionable hint; missing inputs are refused", async () => {
  agc.devices = [];
  if (posix) {
    agc.deviceLimit = true;
    const r = await client.call("sign", { action: "register_device" });
    assert.equal(r.data.error.code, "SIGN_CLOUD_REJECTED");
    assert.match(r.data.error.hint, /Device limit/);
    agc.deviceLimit = false;
  }
  const noDevices = await client.call("sign", { action: "profile_create", id: "c1", bundle: "com.example.mock", out: path.join(work, "x.p7b") });
  assert.equal(noDevices.data.error.code, "DEVICE_UNAVAILABLE");
  for (const args of [{ action: "delete_certificate" }, { action: "profile_delete" }, { action: "certificate_create", name: "x" }]) {
    assert.equal((await client.call("sign", args)).data.error.code, "INVALID_INPUT", JSON.stringify(args));
  }
});

test("team lookup failures, invalid responses and empty teams prevent AGC writes", async () => {
  for (const failure of [{ status: 503, body: {} }, { status: 200, body: {} }, { status: 200, body: { teams: [{ id: 7 }] } }, { status: 200, body: { teams: [] } }]) {
    agc.teamFailure = failure;
    const writes = agc.calls.filter((c) => c.startsWith("POST")).length;
    try {
      const r = await client.call("sign", { action: "certificate_create", csr: "/x.csr", name: "x", out: path.join(work, "team-failed.cer") });
      assert.equal(r.isError, true, JSON.stringify(r));
      assert.ok(["HTTP_ERROR", "EVIDENCE_MISSING", "CLOUD_RESPONSE_INVALID"].includes(r.data.error.code), JSON.stringify(r));
      assert.equal(agc.calls.filter((c) => c.startsWith("POST")).length, writes);
      assert.equal(fs.existsSync(path.join(work, "team-failed.cer")), false);
    } finally { agc.teamFailure = undefined; }
  }
});

test("logout wins against an in-flight refresh and credentials cannot be resurrected", async () => {
  ageSession(); agc.delayRefresh = true;
  const pending = client.call("sign", { action: "certificates" });
  try {
    for (let i = 0; i < 100 && !agc.pendingRefresh; i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(agc.pendingRefresh, "refresh must be in flight before logout");
    await call("auth", { action: "logout", provider: "developer" });
    agc.pendingRefresh(); agc.pendingRefresh = undefined;
    assert.equal((await pending).data.error.code, "AUTH_REQUIRED");
    assert.equal((await call("auth", { action: "status", provider: "developer" })).logged_in, false);
    assert.equal((await client.call("sign", { action: "certificates" })).data.error.code, "AUTH_REQUIRED");
  } finally { agc.delayRefresh = false; agc.pendingRefresh?.(); agc.pendingRefresh = undefined; await pending; }
});

// The MCP process can hold a short write transaction during startup maintenance.
// Only the separate fixture writer waits here. A persistent lock still fails the test.
async function credentialFixture(state) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(state, "state.db"));
  db.exec("PRAGMA busy_timeout=5000");
  return db;
}

test("credential read errors remain visible in auth and doctor", async () => {
  const state = path.join(work, "unreadable-auth");
  const isolated = connect({ DEVECO_STATE_DIR: state, DEVECO_CONFIG: path.join(work, "config.json") });
  try {
    await isolated.initialize();
    const query = () => isolated.call("auth", { action: "status", provider: "developer" });
    assert.equal((await query()).data.logged_in, false);
    const db = await credentialFixture(state);
    try { db.prepare("INSERT INTO credentials(provider,data) VALUES(?,?)").run("developer", Buffer.alloc(52)); }
    finally { db.close(); }
    const result = await query();
    assert.equal(result.isError, true);
    assert.equal(result.data.error.code, "AUTH_REQUIRED");
    assert.equal(result.data.error.details.provider, "developer");
    assert.ok(!fs.existsSync(path.join(state, "credential.key")), "read-only status must not create a replacement key");
    const report = await isolated.call("doctor", { remote: false });
    const auth = report.data.checks.find(c => c.name === "auth");
    assert.equal(auth.ok, false);
    assert.equal(auth.detail.find(p => p.provider === "developer").error.code, "AUTH_REQUIRED");
  } finally { await isolated.close(); }
});

test("combined status identifies the incomplete account and preserves its stored data", async () => {
  const state = path.join(work, "incomplete-auth");
  const isolated = connect({ DEVECO_STATE_DIR: state, DEVECO_CONFIG: path.join(work, "config.json") });
  try {
    await isolated.initialize();
    const both = () => isolated.call("auth", { action: "status" });
    assert.equal((await both()).isError, false);
    const db = await credentialFixture(state);
    try {
      const provider = "codegenie";
      const key = crypto.randomBytes(32);
      fs.writeFileSync(path.join(state, "credential.key"), key, { flag: "wx", mode: 0o600 });
      const seal = (fields) => {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(Buffer.from(provider));
        const stored = { saved: Date.now(), access: "private-placeholder", jwt: "mock", userId: "id", userName: "name", ...fields };
        const body = Buffer.concat([cipher.update(JSON.stringify(stored)), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), body]);
      };
      const put = db.prepare("INSERT OR REPLACE INTO credentials(provider,data) VALUES(?,?)");
      const market = { region: "cn", site: "CN" };
      for (const data of [null, seal({}), seal({ ...market, expires: "invalid" })]) {
        put.run(provider, data);
        const result = await both();
        assert.equal(result.isError, true);
        assert.equal(result.data.error.code, "AUTH_REQUIRED");
        assert.equal(result.data.error.details.provider, provider);
        assert.match(result.data.error.hint, /auth action=login provider=codegenie/);
        assert.doesNotMatch(JSON.stringify(result.data), /private-placeholder/);
        const row = db.prepare("SELECT data FROM credentials WHERE provider=?").get(provider);
        assert.deepEqual(row.data && Buffer.from(row.data), data);
      }
      const other = await isolated.call("auth", { action: "status", provider: "developer" });
      assert.equal(other.isError, false);
      assert.equal(other.data.logged_in, false);
      put.run(provider, seal({ ...market, expires: 0 }));
      const expired = await isolated.call("auth", { action: "status", provider });
      assert.equal(expired.isError, false);
      assert.equal(expired.data.logged_in, false);
    } finally { db.close(); }
  } finally { await isolated.close(); }
});
