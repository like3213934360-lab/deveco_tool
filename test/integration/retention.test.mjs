import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { connect } from "../support/mcp.mjs";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { importFixture } from "../support/bundle.mjs";
import { workspace, temporaryDirectory } from "../support/workspace.mjs";

const fixture = temporaryDirectory("deveco-export-identity-");
const bundle = path.join(fixture, "identity.mjs");
after(() => fs.rmSync(fixture, { recursive: true, force: true }));
const { exportIdentity } = await importFixture(bundle, { stdin: { contents: "export { exportIdentity } from './src/core/artifacts.ts';", resolveDir: path.resolve(import.meta.dirname, "../..") } });
const exportSchema = "CREATE TABLE exported_files(path TEXT PRIMARY KEY,created INTEGER NOT NULL,identity TEXT NOT NULL)";
function seedExport(db, file, created) {
  db.prepare("INSERT INTO exported_files VALUES(?,?,?)").run(file, created, exportIdentity(file));
}

async function waitForRetentionLog(client) {
  await client.initialize();
  const started = Date.now();
  while (!client.stderr.includes("[retention]") && Date.now() - started < 5000) await delay(20);
  return started;
}

test("a corrupt store fails doctor and jobs without replacing the database or hiding local tools", async () => {
  const state = temporaryDirectory("deveco-corrupt-state-");
  const file = path.join(state, "state.db"), original = Buffer.alloc(4096, 0x41);
  fs.writeFileSync(file, original);
  // Isolate the required SDK metadata from the machine's connected devices.
  const sdk = path.join(state, "sdk/default");
  fs.mkdirSync(sdk, { recursive: true });
  fs.writeFileSync(path.join(sdk, "sdk-pkg.json"), JSON.stringify({ data: { apiVersion: 26 } }));
  const client = connect({ DEVECO_HOME: state, DEVECO_STATE_DIR: state, DEVECO_CONFIG: undefined, DEVECO_COORDINATION_DIR: path.join(state, "coordination") });
  try {
    await client.initialize();
    const { data, isError } = await client.call("doctor", { remote: false });
    assert.equal(isError, false);
    const { version, build_id, node } = data.server;
    assert.deepEqual((await client.call("doctor", { server_only: true })).data, { server: { version, build_id, node } });
    const check = name => data.checks.find(item => item.name === name);
    assert.ok(check("toolchain").ok && check("sdk").ok);
    assert.equal(check("state").detail.code, "STATE_CORRUPT");
    assert.match(check("state").fix, /Preserve state\.db/);
    assert.equal(data.ok, false);
    const jobs = await client.call("job", { action: "list" });
    assert.equal(jobs.isError, true);
    assert.equal(jobs.data.error.code, "STATE_CORRUPT");
    assert.equal((await client.call("discover", { query: "ui.find" })).isError, false);
    assert.deepEqual(fs.readFileSync(file), original);
    assert.deepEqual(fs.readdirSync(state).filter(name => name.startsWith("state.db")), ["state.db"]);
  } finally {
    await client.close();
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test("startup removes expired invalid hot states, preserving valid, fresh and pinned state", async (t) => {
  const state = temporaryDirectory("deveco-retention-hot-"), dir = path.join(state, "hotpath");
  fs.mkdirSync(dir); const validModule = path.join(state, "project/entry"); fs.mkdirSync(validModule, { recursive: true });
  const files = ["a", "b", "c", "d", "e"].map((s) => path.join(dir, s.repeat(16) + ".json"));
  for (const [i, file] of files.entries()) {
    fs.writeFileSync(file, i === 4 ? "{interrupted" : JSON.stringify({ moduleRoot: i === 1 ? validModule : path.join(state, "gone/entry") }));
    if (i !== 2) fs.utimesSync(file, 1, 1);
  }
  const held = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  await once(held, "spawn");
  const db = new DatabaseSync(path.join(state, "state.db"));
  db.exec("CREATE TABLE retention_pins(path TEXT,owner TEXT,pid INTEGER,kind TEXT,PRIMARY KEY(path,owner))");
  const pinned = fs.realpathSync.native(files[3]);
  db.prepare("INSERT INTO retention_pins VALUES(?,'live',?,'use')").run(process.platform === "win32" ? pinned.toLowerCase() : pinned, held.pid); db.close();
  const client = connect({ DEVECO_STATE_DIR: state, DEVECO_CONFIG: undefined, DEVECO_COORDINATION_DIR: path.join(state, "coordination") });
  try {
    await client.initialize(); const deadline = Date.now() + 3000;
    while ([files[0], files[4]].some((file) => fs.existsSync(file)) && Date.now() < deadline) await delay(20);
    assert.equal(fs.existsSync(files[0]), false, "expired state with a missing module must be reclaimed");
    assert.equal(fs.existsSync(files[4]), false, "an interrupted cache write cannot live forever");
    for (const i of [1, 2, 3]) assert.ok(fs.existsSync(files[i]), `protected state ${i}`);
    assert.doesNotMatch(client.stderr, /\[retention\]/);
  } finally { await client.close(); const end = once(held, "close"); held.kill(); await end; fs.rmSync(state, { recursive: true, force: true }); }
});

test("startup expires audit rows at their deadlines without new operations", async () => {
  const state = temporaryDirectory("deveco-retention-audit-");
  const deadline = Date.now() + 2500;
  const seed = new DatabaseSync(path.join(state, "state.db"));
  try {
    seed.exec("CREATE TABLE audit_events(id TEXT PRIMARY KEY, owner TEXT NOT NULL, created INTEGER NOT NULL, data TEXT NOT NULL)");
    for (const [id, created] of [["expired", 0], ["soon", deadline - 86400000], ["fresh", Date.now()]])
      seed.prepare("INSERT INTO audit_events VALUES(?,?,?,?)").run(id, id, created, JSON.stringify({ id }));
  } finally { seed.close(); }
  const client = connect({ DEVECO_STATE_DIR: state, DEVECO_CONFIG: undefined, DEVECO_COORDINATION_DIR: path.join(state, "coordination") });
  try {
    await client.initialize();
    const db = new DatabaseSync(path.join(state, "state.db"), { readOnly: true });
    try {
      // The stdio handshake may finish while startup still holds the journal-mode lock.
      db.exec("PRAGMA busy_timeout=500");
      const ids = () => db.prepare("SELECT data FROM audit_events ORDER BY created").all().map((r) => JSON.parse(r.data).id);
      while (Date.now() < deadline && ids().includes("expired")) await delay(20);
      assert.deepEqual(ids(), ["soon", "fresh"]);
      while (Date.now() < deadline + 1500 && ids().includes("soon")) { await client.request("ping", {}); await delay(20); }
      assert.deepEqual(ids(), ["fresh"]); assert.doesNotMatch(client.stderr, /\[retention\]/);
    } finally { db.close(); }
  } finally { await client.close(); fs.rmSync(state, { recursive: true, force: true }); }
});

test("owned test workspaces expire only after 24 hours and all parent/child users exit", async () => {
  const old = workspace("retention-old"), held = workspace("retention-held"), fresh = workspace("retention-fresh"), external = workspace("retention-external", true);
  const state = temporaryDirectory("deveco-retention-workspaces-");
  const outside = path.join(state, "keep.txt"); fs.writeFileSync(outside, "user file");
  const unowned = path.join(path.dirname(old.directory), path.basename(old.directory) + "-unowned"); fs.mkdirSync(unowned); fs.writeFileSync(path.join(unowned, "keep"), "not disposable");
  // A PID that just exited can be reused by a collector or a parallel test.
  const deadPid = 0x7fff_ffff;
  assert.throws(() => process.kill(deadPid, 0), { code: "ESRCH" });
  const marker = (area, age) => { const file = path.join(area.directory, ".deveco-temporary.json"), value = JSON.parse(fs.readFileSync(file)); fs.writeFileSync(file, JSON.stringify({ ...value, created: Date.now() - age, pids: [deadPid] })); };
  marker(old, 86400001); marker(held, 86400001); marker(fresh, 0); marker(external, 86400001);
  fs.symlinkSync(outside, path.join(old.directory, "external.txt"));
  const child = connect({ DEVECO_STATE_DIR: path.join(held.directory, "state"), DEVECO_CONFIG: undefined, DEVECO_COORDINATION_DIR: path.join(state, "coordination") });
  let collector;
  try {
    await child.initialize();
    assert.ok(JSON.parse(fs.readFileSync(path.join(held.directory, ".deveco-temporary.json"))).pids.includes(child.child.pid));
    collector = connect({ DEVECO_STATE_DIR: path.join(state, "collector"), DEVECO_CONFIG: undefined, DEVECO_COORDINATION_DIR: path.join(state, "coordination") });
    await collector.initialize(); const deadline = Date.now() + 3000;
    while ([old, external].some((area) => fs.existsSync(area.directory)) && Date.now() < deadline) await delay(20);
    assert.equal(fs.existsSync(old.directory), false); assert.equal(fs.existsSync(external.directory), false); assert.ok(fs.existsSync(held.directory)); assert.ok(fs.existsSync(fresh.directory));
    assert.equal(fs.readFileSync(outside, "utf8"), "user file"); assert.ok(fs.existsSync(unowned));
    await collector.close(); await child.close();
    collector = connect({ DEVECO_STATE_DIR: path.join(state, "collector"), DEVECO_CONFIG: undefined, DEVECO_COORDINATION_DIR: path.join(state, "coordination") });
    await collector.initialize(); const stopped = Date.now() + 3000;
    while (fs.existsSync(held.directory) && Date.now() < stopped) await delay(20);
    assert.equal(fs.existsSync(held.directory), false, `a dead parent and closed child no longer pin a workspace\n${collector.stderr}`);
    assert.doesNotMatch(collector.stderr, /\[retention\]/);
  } finally { await child.close(); await collector?.close(); for (const area of [old, held, fresh, external]) area.remove(); fs.rmSync(unowned, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true }); }
});

test("startup ignores unowned path-only receipts and preserves the files at those paths", async () => {
  const area = workspace("retention-path-only");
  const state = area.directory, replaced = path.join(state, "reused.png");
  const db = new DatabaseSync(path.join(state, "state.db"));
  db.exec("CREATE TABLE exports(path TEXT PRIMARY KEY,created INTEGER NOT NULL)");
  db.prepare("INSERT INTO exports VALUES(?,0)").run(replaced);
  db.close();
  fs.writeFileSync(replaced, "contents from a different writer");
  const client = connect({ DEVECO_STATE_DIR: state, DEVECO_CONFIG: undefined });
  try {
    await client.initialize();
    assert.equal((await client.call("job", { action: "list" })).isError, false);
    const check = new DatabaseSync(path.join(state, "state.db"), { readOnly: true });
    try {
      assert.equal(check.prepare("SELECT COUNT(*) AS n FROM exports").get().n, 1);
      assert.equal(check.prepare("SELECT COUNT(*) AS n FROM exported_files").get().n, 0);
      assert.equal(fs.readFileSync(replaced, "utf8"), "contents from a different writer");
    } finally { check.close(); }
  } finally { await client.close(); area.remove(); }
});

test("MCP expires media and exports at their deadline without jobs, and remains responsive during cleanup", async (t) => {
  const state = temporaryDirectory("deveco-retention-");
  const dir = path.join(state, "artifacts");
  fs.mkdirSync(dir);
  const db = new DatabaseSync(path.join(state, "state.db"));
  // Persistent output from an earlier session; startup supplies the remaining real schema.
  db.exec(`CREATE TABLE artifacts(id TEXT PRIMARY KEY,job_id TEXT,file TEXT NOT NULL,mime TEXT NOT NULL,bytes INTEGER NOT NULL,created INTEGER NOT NULL); ${exportSchema}`);
  const put = db.prepare("INSERT INTO artifacts VALUES(?,NULL,?,'video/mp4',1,?)");
  const expired = [];
  db.exec("BEGIN");
  for (let i = 0; i < 512; i++) {
    const file = path.join(dir, `old-${i}.mp4`);
    fs.writeFileSync(file, "x");
    put.run(`old-${i}`, file, 0);
    expired.push(file);
  }
  db.exec("COMMIT");
  const discardedPack = path.join(state, "kb", "unused-pack-1234567890abcdef");
  fs.mkdirSync(discardedPack, { recursive: true });
  for (let i = 0; i < 512; i++) fs.writeFileSync(path.join(discardedPack, `doc-${i}`), "x");
  const deadline = Date.now() + 2500;
  const media = path.join(dir, "due.mp4"), copy = path.join(state, "copy.mp4");
  const orphan = path.join(dir, "unfinished.mp4"), fresh = path.join(dir, "fresh.mp4");
  const user = path.join(state, "user.mp4");
  for (const file of [media, copy, orphan, fresh, user]) fs.writeFileSync(file, "x");
  put.run("due", media, deadline - 86400000);
  put.run("fresh", fresh, Date.now());
  seedExport(db, copy, deadline - 86400000);
  fs.utimesSync(orphan, (deadline - 86400000) / 1000, (deadline - 86400000) / 1000);
  db.close();
  const client = connect({ DEVECO_STATE_DIR: state, DEVECO_CONFIG: undefined });
  try {
    await client.initialize();
    assert.ok(Date.now() < deadline, "Fixture must still be unexpired when the server starts");
    assert.ok(fs.existsSync(media));
    assert.ok(fs.existsSync(copy));
    const latencies = [];
    let callsDuringCleanup = 0, callsDuringPackCleanup = 0;
    while (Date.now() < deadline + 5000) {
      const deleting = expired.some((file) => fs.existsSync(file));
      const start = performance.now();
      const response = await client.request("ping", {}, 1000);
      latencies.push(performance.now() - start);
      assert.deepEqual(response.result, {});
      if (deleting) callsDuringCleanup++;
      if (!deleting && fs.existsSync(discardedPack)) callsDuringPackCleanup++;
      if (!deleting && [media, copy, orphan, discardedPack].every((file) => !fs.existsSync(file))) break;
      await delay(10);
    }
    assert.ok(callsDuringCleanup > 0, "Protocol requests must run while the backlog is being removed");
    assert.ok(callsDuringPackCleanup > 0, "Protocol requests must also run during recursive package cleanup");
    assert.equal(fs.existsSync(discardedPack), false);
    assert.deepEqual(expired.filter((file) => fs.existsSync(file)), []);
    assert.deepEqual([media, copy, orphan].map((file) => fs.existsSync(file)), [false, false, false]);
    assert.ok(fs.existsSync(fresh));
    assert.ok(fs.existsSync(user));
    assert.doesNotMatch(client.stderr, /\[retention\]/);
    t.diagnostic(`512 expired files and 512 package files; ${callsDuringCleanup}/${callsDuringPackCleanup} pings during cleanup; max ping ${Math.max(...latencies).toFixed(1)} ms; expiry observed ${Date.now() - deadline} ms after deadline`);
  } finally {
    await client.close();
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test("MCP logs a bounded failure summary, never retries the file and preserves the exclusion after restart", async (t) => {
  const state = temporaryDirectory("deveco-retention-failure-");
  const blocked = path.join(state, "export-0.mp4");
  const db = new DatabaseSync(path.join(state, "state.db"));
  db.exec(exportSchema);
  db.exec("BEGIN");
  for (let i = 0; i < 70; i++) {
    const file = path.join(state, `export-${i}.mp4`);
    fs.mkdirSync(file);
    fs.writeFileSync(path.join(file, "keep"), "user content");
    seedExport(db, file, 0);
  }
  const healthy = path.join(state, "healthy.mp4");
  fs.writeFileSync(healthy, "expiring normally");
  seedExport(db, healthy, Date.now() - 86400000 + 1500);
  db.exec("COMMIT");
  db.close();
  const env = { DEVECO_STATE_DIR: state, DEVECO_CONFIG: undefined };
  let client = connect(env);
  try {
    const started = await waitForRetentionLog(client);
    assert.match(client.stderr, /70 deletion\(s\) failed.*Automatic retries disabled, including after restart/);
    assert.equal(fs.readFileSync(path.join(blocked, "keep"), "utf8"), "user content");
    fs.rmSync(blocked, { recursive: true }); // Correct the obstruction without generating a new MCP export.
    fs.writeFileSync(blocked, "retained for manual cleanup");
    while (Date.now() - started < 31000) {
      assert.deepEqual((await client.request("ping", {}, 1000)).result, {});
      assert.ok(fs.existsSync(blocked), "A failed file must not be retried, even after its permissions/obstruction change");
      await delay(100);
    }
    assert.equal(fs.existsSync(healthy), false, "Failures must not block other expiry deadlines");
    const lines = client.stderr.split("\n").filter((line) => line.startsWith("[retention]"));
    assert.equal(lines.length, 1);
    assert.ok(lines[0].length < 600, "One bounded summary, not one log per file or per poll");
    await client.close();
    client = connect(env);
    await client.initialize();
    await delay(1200);
    assert.equal(fs.readFileSync(blocked, "utf8"), "retained for manual cleanup");
    assert.doesNotMatch(client.stderr, /\[retention\]/, "Restart must not retry or relog the failed files");
    const check = new DatabaseSync(path.join(state, "state.db"), { readOnly: true });
    try { assert.equal(check.prepare("SELECT COUNT(*) AS n FROM retention_failures").get().n, 70); }
    finally { check.close(); }
    t.diagnostic("70 failed files: one log, no retry after 31 seconds or process restart; healthy export expired");
  } finally {
    await client.close();
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test("an inaccessible cleanup directory stops the cleaner once until a repaired process restarts", async () => {
  const state = temporaryDirectory("deveco-retention-stopped-");
  const dir = path.join(state, "artifacts"), copy = path.join(state, "copy.mp4");
  fs.writeFileSync(dir, "directory obstruction");
  fs.writeFileSync(copy, "await manual repair");
  const db = new DatabaseSync(path.join(state, "state.db"));
  db.exec(exportSchema);
  const deadline = Date.now() + 1500;
  seedExport(db, copy, deadline - 86400000);
  db.close();
  const env = { DEVECO_STATE_DIR: state, DEVECO_CONFIG: undefined };
  let client = connect(env);
  try {
    await waitForRetentionLog(client);
    assert.match(client.stderr, /Cleanup stopped:.*No automatic retry; fix the error and restart MCP/);
    assert.ok(Date.now() < deadline, "The directory error must precede the export deadline");
    fs.unlinkSync(dir);
    fs.mkdirSync(dir);
    while (Date.now() < deadline + 500) {
      assert.deepEqual((await client.request("ping", {}, 1000)).result, {});
      await delay(50);
    }
    assert.ok(fs.existsSync(copy), "Fixing the directory must not silently restart a stopped cleaner");
    assert.equal(client.stderr.split("\n").filter((line) => line.startsWith("[retention]")).length, 1);
    await client.close();
    client = connect(env);
    await client.initialize();
    const restarted = Date.now();
    while (fs.existsSync(copy) && Date.now() - restarted < 5000) {
      await delay(20);
    }
    assert.equal(fs.existsSync(copy), false, "A repaired process restart restores normal expiry");
    assert.doesNotMatch(client.stderr, /\[retention\]/);
  } finally {
    await client.close();
    fs.rmSync(state, { recursive: true, force: true });
  }
});
