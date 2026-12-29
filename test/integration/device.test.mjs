// Real SQLite/device command construction, with no SDK lookup or device process execution.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { importFixture } from "../support/bundle.mjs";
import { temporaryDirectory } from "../support/workspace.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const work = temporaryDirectory("device"), bundle = path.join(work, "device.mjs");
const fixture = globalThis.__devecoDevice = { calls: [], result: { code: 0, signal: null, stdout: '[{"ok":1}]', stderr: "" } };
const m = await importFixture(bundle, { stdin: { contents: `export { recvFile, sendFile, clearLog, sqlite, appDatabasePath, pidOf, launchAndCheck, selectLogLines, hilog } from './src/domains/device.ts';
  export { databases } from './src/domains/scenario.ts';
  export { noteLaunch, repeatHint } from './src/domains/repeat.ts';
  export { grepMatcher } from './src/core/grep.ts';`, resolveDir: root }, plugins: [{ name: "device-process", setup(b) {
    b.onResolve({ filter: /(?:proc|toolchain|ui|ui-media)\.js$/ }, (a) => a.importer.replaceAll("\\", "/").endsWith("/domains/device.ts") ? { path: path.basename(a.path, ".js").replace("ui-media", "ui"), namespace: "fixture" } : undefined);
    b.onLoad({ filter: /.*/, namespace: "fixture" }, (a) => ({ contents: {
      toolchain: `export function toolCommand(name,args){if(name!=='hdc')throw new Error('unexpected tool '+name);return {file:name,args}}`,
      proc: `export async function run(command,options){options.signal?.throwIfAborted();const f=globalThis.__devecoDevice;f.calls.push({command,options});return f.respond ? f.respond(command) : f.result}`,
      ui: `export async function blankScreen(){const f=globalThis.__devecoDevice;f.screenChecks++;return {blank:f.blank,uniform:f.blank?1:0.2}}
           export async function launchOverlap(){return {status:globalThis.__devecoDevice.overlap}}`,
    }[a.path] }));
  } }] });

test("database discovery distinguishes files, sidecars and directories, and compares schema without reading values", async () => {
  const run = input => m.databases("fixture-device", "com.example.demo", input, new AbortController().signal);
  let definition = "CREATE TABLE notes(title TEXT DEFAULT 'sensitive-default')";
  fixture.respond = ({ args }) => {
    const query = args.at(-1);
    if (query.includes("sqlite3")) {
      assert.match(query, /-readonly .*FROM sqlite_master ORDER BY/);
      if (definition === "missing") return { ...fixture.result, stdout: "" };
      if (definition === "empty") return { ...fixture.result, stdout: '[{"pos":0,"objects":0}]' };
      if (!definition) return { ...fixture.result, code: 1, stdout: "Error: file is not a database (26)" };
      return { ...fixture.result, stdout: JSON.stringify([{ pos: 0, objects: 1 }, { pos: 1, type: "table", name: "notes", tbl_name: "notes", sql: definition }]) };
    }
    assert.ok(args.includes("-1F") || query.includes("-1F"));
    return { ...fixture.result, stdout: query.endsWith("/rdb") ? "notes.db\nlock/\nkey/\nlink@\nnotes.db-wal\nnotes.db-compare\n" : "phone/\nwatch/\nfile\n" };
  };
  try {
    assert.deepEqual((await run({})).databases.map(d => d.module), ["phone", "watch"]);
    await assert.rejects(run({ db: "notes.db" }), { code: "CONFLICT" });
    await assert.rejects(run({ db: "/tmp/notes.db" }), { code: "NOT_FOUND" });
    await assert.rejects(run({ expected_schema: "a".repeat(64) }), { code: "INVALID_INPUT" });
    const request = { module: "phone", db: "notes.db" };
    const { schema } = await run(request);
    assert.doesNotMatch(JSON.stringify(schema), /sensitive-default/);
    const compare = { ...request, expected_schema: schema.sha256 };
    assert.equal((await run(compare)).schema.matches, true);
    definition = "CREATE TABLE notes(title TEXT, changed INTEGER)";
    assert.equal((await run(compare)).schema.matches, false);
    definition = "empty";
    assert.deepEqual((await run(request)).schema.objects, []);
    definition = "missing";
    await assert.rejects(run(request), { code:"EVIDENCE_MISSING" });
    definition = "";
    await assert.rejects(run(request), e => e.code === "SQLITE_FAILED" && e.details.reason === "encrypted_or_invalid");
  } finally { delete fixture.respond; }
});

test("log grep rejects malformed and pathological expressions without blocking later reads", async () => {
  const before = fixture.calls.length;
  await assert.rejects(m.hilog("fixture-device", { follow: true, wait_ms: 30000, grep: "[" }), { code: "INVALID_INPUT" });
  assert.equal(fixture.calls.length, before, "a malformed expression never starts the device reader");
  const start = performance.now();
  assert.throws(() => m.selectLogLines("a".repeat(10000) + "!", { limit: 1, match: m.grepMatcher("(a+)+$") }), /100 ms/);
  assert.ok(performance.now() - start < 1500);
  assert.equal(m.selectLogLines("one\nTWO", { limit: 1, match: m.grepMatcher("two") }).text, "TWO");
});
after(() => { fs.rmSync(work, { recursive: true, force: true }); delete globalThis.__devecoDevice; });

test("log filtering precedes limits and follow preserves matches sharing a timestamp", async () => {
  const stamp = '10-16 10:00:00.123';
  const raw = [`${stamp} E app: first needle`, `${stamp} E app: second needle`, `${stamp} I noise`, '10-16 10:00:01.000 I noise'].join('\n');
  const match = m.grepMatcher('needle');
  assert.match(m.selectLogLines(raw, { limit: 1, match }).text, /second needle$/);
  const first = m.selectLogLines(raw, { limit: 1, match, cursor: '10-16 09:59:59.000' });
  assert.match(first.text, /first needle$/); assert.equal(first.has_more, true);
  const second = m.selectLogLines(raw, { limit: 1, match, cursor: first.cursor });
  assert.match(second.text, /second needle$/); assert.equal(second.has_more, false);
  assert.equal(m.selectLogLines(raw, { limit: 1, match, cursor: second.cursor }).text, '');
  assert.equal(m.selectLogLines(raw, { limit: 3, match, lower: Date.UTC(2000, 9, 16, 10, 0, 1) }).text, '');
  fixture.respond = ({ args }) => {
    assert.match(args.at(-1), /tail -n 50002$/);
    return { code: 0, stdout: raw + '\n__DEVECO_HILOG_EXIT__0\n', stderr: '', truncated: false };
  };
  try { const result = await m.hilog('fixture-device', { lines: 1, grep: 'needle' }); assert.match(result.tail, /second needle$/); assert.equal(result.scan.has_more, true); }
  finally { delete fixture.respond; }
});

test("snapshot reports HiLog failures independently of the final shell pipe", async () => {
  try {
    for (const [code, stdout] of [
      [0, 'permission denied\n__DEVECO_HILOG_EXIT__13\n'],
      [1, '__DEVECO_HILOG_EXIT__0\n'],
      [0, 'output cut off before the receipt'],
    ]) {
      fixture.respond = () => ({ code, stdout, stderr: '' });
      await assert.rejects(m.hilog('fixture-device', { lines: 10 }), { code: 'DEVICE_OUTPUT_INVALID' });
    }
    fixture.respond = () => ({ code: 0, stdout: '__DEVECO_HILOG_EXIT__0\n', stderr: '' });
    assert.equal((await m.hilog('fixture-device', { lines: 10 })).lines, 0);
  } finally { delete fixture.respond; }
});

test("HiLog rejects ambiguous time ranges before reading the clock or process ID", async () => {
  const before = fixture.calls.length;
  for (const args of [{ from: '5000h' }, { from: '' }, { from: '1m', to: '2m' }, { follow: true, from: '1m' }, { cursor: '01-01 00:00:00.000' }, { wait_ms: 0 }])
    await assert.rejects(m.hilog('fixture-device', { bundle: 'com.example.app', ...args }), { code: 'INVALID_INPUT' });
  assert.equal(fixture.calls.length, before);
});

test("timed bundle logs read the process and clock once, then filter by both", async () => {
  const app = "com.example.app", calls = [];
  fixture.respond = ({ args }) => {
    const cmd = args.slice(3).join(" ");
    calls.push(cmd);
    let stdout;
    if (cmd.startsWith("pidof ")) stdout = "42";
    else if (cmd.includes("pidof")) stdout = "PID 0 42 43\r\nCLOCK 0 20270101000030\r\n";
    else stdout = "12-31 23:59:58.000 I old\n01-01 00:00:29.250 I recent\n__DEVECO_HILOG_EXIT__0\n";
    return { code: 0, stdout, stderr: "" };
  };
  try {
    for (const options of [{ from: "5s" }, { from: "5s", to: "0s" }, { follow: true, wait_ms: 0 }]) {
      calls.length = 0;
      const result = await m.hilog("fixture-device", { bundle: app, ...options });
      assert.equal(calls.length, 2);
      assert.match(calls[0], /pidof com\.example\.app.*date \+%Y%m%d%H%M%S/);
      assert.match(calls[1], /hilog -x -P 42 /);
      assert.equal(result.tail, "01-01 00:00:29.250 I recent");
    }
    for (const options of [{}, { follow: true, wait_ms: 0, cursor: "01-01 00:00:28.000" }]) {
      calls.length = 0;
      await m.hilog("fixture-device", { bundle: app, ...options });
      assert.equal(calls.length, 2);
      assert.equal(calls[0], "pidof " + app);
    }
  } finally { delete fixture.respond; }
});

test("combined log queries reject partial observations without retries or unscoped reads", async () => {
  const read = (bundle = "com.example.app") => m.hilog("fixture-device", { bundle, from: "5s" });
  const stdout = "PID 0 42\nCLOCK 0 20270101000030\n";
  try {
    const start = fixture.calls.length;
    await assert.rejects(read("bad; id"), { code: "INVALID_INPUT" });
    assert.equal(fixture.calls.length, start);
    for (const [patch, code = "DEVICE_OUTPUT_INVALID"] of [
      [{ code: 1 }], [{ truncated: true }], [{ stderr: "permission denied" }],
      [{ stdout: stdout.replace("PID 0", "PID 2") }], [{ stdout: stdout.replace("42", "42 invalid") }],
      [{ stdout: stdout.replace("PID 0 42", "PID 1 ") }, "NOT_FOUND"],
      [{ stdout: stdout.replace("CLOCK 0", "CLOCK 1") }, "DEVICE_UNAVAILABLE"],
      [{ stdout: stdout.replace("202701", "bad") }, "DEVICE_UNAVAILABLE"],
      [{ stdout: stdout.replace("20270101", "20270229") }],
      [{ stdout: "PID 0 42\n" }], [{ stdout: "noise\n" + stdout }], [{ stdout: stdout + "unexpected\n" }],
    ]) {
      fixture.respond = () => ({ code: 0, stdout, stderr: "", ...patch });
      const before = fixture.calls.length;
      await assert.rejects(read(), { code });
      assert.equal(fixture.calls.length, before + 1);
    }
  } finally { delete fixture.respond; }
});

test("HiLog snapshot windows and earlier cursors cross December to January", async () => {
  const raw = [
    '12-31 23:58:59.000 I outside the requested window',
    '12-31 23:59:58.000 I before midnight',
    '01-01 00:00:10.000 I after midnight',
    '01-01 00:00:25.000 I after the upper bound',
  ].join('\n');
  fixture.respond = ({ args }) => {
    const command = args.at(-1);
    if (command.startsWith('date ')) return { code: 0, stdout: '20270101000030', stderr: '' };
    return { code: 0, stdout: raw + '\n__DEVECO_HILOG_EXIT__0\n', stderr: '' };
  };
  try {
    const window = await m.hilog('fixture-device', { from: '60s', to: '15s' });
    assert.equal(window.lines, 2);
    assert.match(window.tail, /before midnight[\s\S]+after midnight/);
    assert.match(fixture.calls.at(-1).command.args.at(-1), /12-31 23:59.*01-01 00:00/);
    const past = await m.hilog('fixture-device', { from: '4h', to: '15s' });
    assert.equal(past.lines, 3);
    assert.match(fixture.calls.at(-1).command.args.at(-1), /12-31 20\|12-31 21\|12-31 22\|12-31 23\|01-01 00:00/);
    const older = await m.hilog('fixture-device', { to: '1m' });
    assert.equal(older.lines, 1);
    assert.match(fixture.calls.at(-1).command.args.at(-1), /12-30\|12-31/);
    assert.doesNotMatch(fixture.calls.at(-1).command.args.at(-1), /01-01 00/);
    const page = await m.hilog('fixture-device', { follow: true, cursor: '12-31 23:59:58.000#1', wait_ms: 0, lines: 1 });
    assert.match(page.tail, /after midnight$/);
    assert.equal(page.cursor, '01-01 00:00:10.000#1');
    assert.equal(page.scan.has_more, true);
  } finally { delete fixture.respond; }
});

test("SQLite fails on invalid JSON, command errors or partial output without retrying writes", async () => {
  const original = fixture.result;
  try {
    for (const result of [{ stdout: "not JSON" }, { stdout: "{}" }, { stdout: "[42]" },
      { stdout: "[]", code: 1 }, { stdout: "[]", truncated: true }, { stdout: "[]", stderr: "cannot access database" }]) {
      fixture.result = { ...original, ...result };
      const count = fixture.calls.length;
      await assert.rejects(m.sqlite("fixture-device", ":memory:", "INSERT INTO example VALUES (1)", { write: true }), { code: "SQLITE_FAILED" });
      assert.equal(fixture.calls.length, count + 1);
    }
    fixture.result = { ...original, stdout: "" };
    assert.equal((await m.sqlite("fixture-device", ":memory:", "CREATE TABLE example(id)", { write: true })).output, "");
    fixture.result = { ...original, stdout: "table_name" };
    assert.equal((await m.sqlite("fixture-device", ":memory:", ".tables")).output, "table_name");
  } finally { fixture.result = original; }
});

test("SQLite paths with whitespace or option-like text stay inside one quoted database argument", async () => {
  const result = await m.sqlite("fixture-device", "/data/foo -init /tmp/rc", "SELECT 1");
  assert.deepEqual(result, { rows: [{ ok: 1 }], total: 1 });
  assert.deepEqual(fixture.calls.at(-1).command, {
    file: "hdc", args: ["-t", "fixture-device", "shell", "sqlite3 -json -readonly '/data/foo -init /tmp/rc' 'SELECT 1'"],
  });
  const before = fixture.calls.length;
  await assert.rejects(m.sqlite("fixture-device", "/data/unsafe'path.db", "SELECT 1"), { code: "INVALID_INPUT" });
  assert.equal(fixture.calls.length, before, "a rejected database path never reaches the process runner");
});

test("a broken process probe cannot select a full installation", async () => {
  const probe = () => m.pidOf("fixture-device", "com.example.app");
  try {
    fixture.respond = () => ({ code: 0, stdout: "42 43", stderr: "" });
    assert.equal(await probe(), 42);
    fixture.respond = () => ({ code: 1, stdout: "", stderr: "" });
    assert.equal(await probe(), undefined);
    for (const reply of [{ stdout: "42 error" }, { code: 2 }, { stderr: "permission denied" }, { truncated: true }]) {
      fixture.respond = () => ({ code: 0, stdout: "", stderr: "", ...reply });
      await assert.rejects(probe(), { code: "DEVICE_OUTPUT_INVALID" });
    }
  } finally { delete fixture.respond; }
});

test("launch smoke distinguishes missing processes, fresh crashes, old logs and blank screens", async (t) => {
  const app = "com.example.app", old = `jscrash-${app}-old`, fresh = `jscrash-${app}-new`;
  for (const c of [
    { name: "no process and no new crash", pid: "", logs: [old], blank: false, smoke: "FAIL_NO_PROCESS", crashed: false, started: false },
    { name: "fresh crash without process", pid: "", logs: [old, fresh], blank: false, smoke: "FAIL_CRASH", crashed: true, started: false },
    { name: "fresh crash with surviving process", pid: "42", logs: [old, fresh], blank: false, smoke: "FAIL_CRASH", crashed: true, started: false },
    { name: "old and unrelated crashes do not fail launch", pid: "42", logs: [old, "jscrash-com.other.app-new"], blank: false, smoke: "PASS", crashed: false, started: true },
    { name: "blank screen still fails smoke", pid: "42", logs: [old], blank: true, smoke: "FAIL_BLANK", crashed: false, started: true },
    { name: "controls covered", pid: "42", logs: [old], blank: false, overlap: "failed", smoke: "FAIL_UI_OVERLAP", crashed: false, started: true },
    { name: "unavailable layout", pid: "42", logs: [old], blank: false, overlap: "inconclusive", smoke: "INCONCLUSIVE", crashed: false, started: true },
  ]) await t.test(c.name, async () => {
    let phase = 0;
    fixture.screenChecks = 0; fixture.blank = c.blank; fixture.overlap = c.overlap ?? "passed";
    fixture.respond = ({ args }) => {
      assert.deepEqual(args.slice(0, 3), ["-t", "fixture-device", "shell"]);
      const command = args.slice(3).join(" ");
      let stdout;
      if (++phase === 1) {
        assert.ok(command.includes("Faultlogger"));
        stdout = ["DIRECTORY", old].join("\n");
      } else if (phase === 2) {
        assert.equal(command, `aa force-stop ${app}`);
        stdout = "force stop process successfully.";
      } else if (phase === 3) {
        assert.equal(command, `aa start -b ${app} -a MatrixAbility -m phone`);
        stdout = "start ability successfully.";
      } else {
        assert.equal(phase, 4);
        assert.ok(command.includes(`pidof ${app}`) && command.includes("Faultlogger") && command.includes("WindowManagerService"));
        stdout = [`PID ${c.pid ? 0 : 1} ${c.pid}`, "DIRECTORY", ...c.logs, "WINDOWS", "window sample", "SAMPLE_DONE", ""].join("\n");
      }
      return { code: 0, signal: null, stdout, stderr: "" };
    };
    try {
      const route = [c.name, "finish"].map(key => ({ action: { action: "click" }, selector: { key } }));
      m.noteLaunch("fixture-device", app);
      assert.equal(m.repeatHint("fixture-device", app, route), undefined);
      const result = await m.launchAndCheck("fixture-device", app, "MatrixAbility", "phone", new AbortController().signal, 0);
      assert.equal(phase, 4);
      assert.equal(result.smoke, c.smoke); assert.equal(result.started, c.started); assert.equal(result.crashed, c.crashed);
      assert.deepEqual(result.new_crash_logs, c.crashed ? [fresh] : []);
      assert.equal(fixture.screenChecks, c.started ? 1 : 0);
      assert.equal(!!m.repeatHint("fixture-device", app, route), ["PASS", "INCONCLUSIVE"].includes(c.smoke));
      if (c.smoke === "FAIL_NO_PROCESS") {
        assert.deepEqual(result.next, { tool: "device", action: "log", target: "fixture-device", grep: "com\\.example\\.app", from: "1m" });
        assert.match(result.hint, /without bundle/);
        assert.doesNotMatch(result.hint, /diagnose action=crash/);
      } else if (c.crashed) assert.deepEqual(result.next, { tool: "diagnose", action: "crash", target: "fixture-device", bundle: app });
      else assert.equal(result.next, undefined);
    } finally { delete fixture.respond; }
  });
});

test("SQLite uses the explicit owning module and reports the resolved path when opening fails", async () => {
  const db = m.appDatabasePath("com.example.app", "app.db", "default");
  assert.equal(db, "/data/app/el2/100/database/com.example.app/default/rdb/app.db");
  fixture.result = { code: 1, signal: null, stdout: "", stderr: "Error: unable to open database file" };
  await assert.rejects(m.sqlite("fixture-device", db, ".tables"), (error) => {
    assert.equal(error.code, "SQLITE_FAILED");
    assert.equal(error.details.db, db);
    assert.match(error.hint, /exact bundle, owning module and db name/);
    return true;
  });
  assert.deepEqual(fixture.calls.at(-1).command.args, [
    "-t", "fixture-device", "shell", "sqlite3 -readonly '/data/app/el2/100/database/com.example.app/default/rdb/app.db' '.tables'",
  ]);
});


test('failed file receive preserves old bytes and clean-log failure is not success',async()=>{
  const local=path.join(work,'received');fs.writeFileSync(local,'original');
  for(const result of [{code:1,stdout:'FileTransfer finish',stderr:'failed'}, {code:0,stdout:'[Fail] permission denied',stderr:''}]) {
    fixture.respond=()=>result;
    await assert.rejects(m.recvFile('fixture-device','/remote',local),{code:'PROCESS_FAILED'});
    assert.equal(fs.readFileSync(local,'utf8'),'original');
    await assert.rejects(m.sendFile('fixture-device',local,'/remote'),{code:'PROCESS_FAILED'});
    await assert.rejects(m.clearLog('fixture-device'));
  }
  fixture.respond=({args})=>{fs.writeFileSync(args.at(-1),'new bytes');return {code:0,stdout:'FileTransfer finish, Size:9',stderr:''}};
  assert.equal((await m.recvFile('fixture-device','/remote',local)).bytes,9);assert.equal(fs.readFileSync(local,'utf8'),'new bytes');
  assert.deepEqual(fs.readdirSync(work).filter(x=>x.startsWith('.deveco-recv-')),[]);delete fixture.respond;
});

test("unreadable crash inventory cannot become a successful launch", async () => {
  fixture.calls = [];
  fixture.respond = () => ({ code: 0, stdout: "Permission denied", stderr: "" });
  try {
    await assert.rejects(m.launchAndCheck("fixture-device", "com.test", "Main", undefined, new AbortController().signal, 0), { code: "EVIDENCE_MISSING" });
    assert.equal(fixture.calls.length, 1);
  } finally { delete fixture.respond; }
});

test("restart requires a complete stop receipt and never replays a launch or incomplete observation", async () => {
  const launch = (bundle = "com.test") => m.launchAndCheck("fixture-device", bundle, "Main", undefined, new AbortController().signal, 0);
  try {
    for (const reply of ["", "permission denied", "start ability successfully.", "force stop process successfully.\nerror"]) {
      fixture.calls = [];
      fixture.respond = ({args}) => ({ code: 0, stdout: args[3].includes("Faultlogger") ? "Fault log list:" : reply, stderr: "" });
      await assert.rejects(launch(), { code: "DEVICE_COMMAND_FAILED" });
      assert.equal(fixture.calls.length, 2);
      assert.ok(!fixture.calls.some(c => c.command.args.join(" ").includes("aa start")));
    }
    fixture.calls = [];
    const replies = ["Fault log list:", "force stop process successfully.", "failed: start ability successfully."];
    fixture.respond = () => ({ code: 0, stdout: replies.shift(), stderr: "" });
    await assert.rejects(launch(), { code: "LAUNCH_FAILED" });
    assert.equal(fixture.calls.length, 3);
    for (const [sample, code] of [
      ["PID 0 42\nDIRECTORY\nWINDOWS", "EVIDENCE_MISSING"],
      ["PID 0 42\nDIRECTORY\nWINDOWS\nSAMPLE_DONE", "EVIDENCE_MISSING"],
      ["PID 2 \nFault log list:\nWINDOWS\nSAMPLE_DONE", "DEVICE_OUTPUT_INVALID"],
      ["PID 0 garbage\nFault log list:\nWINDOWS\nSAMPLE_DONE", "DEVICE_OUTPUT_INVALID"],
      ["PID 0 42\nPermission denied\nWINDOWS\nSAMPLE_DONE", "EVIDENCE_MISSING"],
    ]) {
      fixture.calls = [];
      const replies = ["Fault log list:", "force stop process successfully.", "start ability successfully.", sample];
      fixture.respond = () => ({ code: 0, stdout: replies.shift(), stderr: "" });
      await assert.rejects(launch(), { code });
      assert.equal(fixture.calls.length, 4);
    }
    fixture.calls = [];
    fixture.respond = () => ({ code: 0, stdout: "Fault log list:", stderr: "" });
    await assert.rejects(launch("com.test; unwanted"), { code: "INVALID_INPUT" });
    assert.ok(!fixture.calls.some(call => call.command.args.join(" ").includes("unwanted")));
  } finally { delete fixture.respond; }
});
