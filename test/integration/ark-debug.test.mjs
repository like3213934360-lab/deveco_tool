// Ark VM WebSocket lifecycle on loopback. Only HDC and its port forwarding are replaced.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { WebSocketServer } from "ws";
import { importFixture } from "../support/bundle.mjs";
import { temporaryDirectory } from "../support/workspace.mjs";

const work = temporaryDirectory("ark-debug");
const { arkDebug } = await importFixture(path.join(work, "ark.mjs"), {
  entryPoints: ["src/domains/ark-debug.ts"],
  plugins: [{ name: "ark-transport", setup(build) {
    build.onResolve({ filter: /\/(device|device-resources|proc|toolchain)\.js$/ }, ({ importer, path: file }) =>
      path.basename(importer) === "ark-debug.ts" ? { path: path.basename(file, ".js"), namespace: "transport" } : undefined);
    build.onLoad({ filter: /.*/, namespace: "transport" }, ({ path: file }) => ({ contents: {
      device: `export const shell = (_target, args) => globalThis.__ark.shell(args.join(" "));
        export const deviceSummary = null, forceStop = null, install = null, pidOf = null, resolveTarget = null;`,
      "device-resources": `export const localPort = () => globalThis.__ark.port;
        export const installForward = () => globalThis.__ark.forwards++;
        export const removeForward = () => globalThis.__ark.forwards--;`,
      proc: 'export const run = (_, options) => options.onLine("42 example.app", "stdout");',
      toolchain: "export const toolCommand = () => null;",
    }[file] }));
  } }],
});
after(() => fs.rmSync(work, { recursive: true, force: true }));

async function attach(t) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  let ws;
  const post = (method, params = {}) => ws.send(JSON.stringify({ method, params }));
  const file = "pages/Main.ets";
  const fixture = globalThis.__ark = {
    forwards: 0, port: server.address().port, methods: [], detached: 0,
    shell(command) {
      if (command === "pidof example.app") return { code: 0, stdout: "42" };
      if (command === "aa attach -b example.app") return { code: 0, stdout: "attach app debug successfully" };
      assert.equal(command, "aa detach -b example.app");
      if (fixture.failDetach) return { code: 1, stdout: "failure" };
      fixture.detached++;
      return { code: 0, stdout: "detach app debug successfully" };
    },
    post, file,
    pause() {
      post("Debugger.paused", { reason: "other", hitBreakpoints: ["bp"], callFrames: [{
        callFrameId: "frame", location: { scriptId: "1", lineNumber: 6 }, functionName: "onClick",
        scopeChain: [{ type: "local", object: { objectId: "locals" } }],
      }] });
    },
  };
  server.on("connection", socket => {
    ws = socket;
    socket.on("message", bytes => {
      const { id, method, params } = JSON.parse(bytes);
      fixture.methods.push(method);
      let result = {};
      if (method === "Debugger.enable") post("Debugger.scriptParsed", { scriptId: "1", url: file });
      if (method === "Debugger.setBreakpointByUrl") {
        result = { breakpointId: "bp", locations: fixture.unbound ? [] : [{ lineNumber: params.lineNumber }] };
        if (fixture.resolveEarly) post("Debugger.breakpointResolved", { breakpointId: "bp", location: { lineNumber: params.lineNumber } });
      }
      if (method === "Debugger.evaluateOnCallFrame") result = { result: { type: "object", objectId: "probe" } };
      if (method === "Runtime.getProperties") {
        if (fixture.resumeDuringRead) post("Debugger.resumed");
        result = { result: [{ name: "value", value: { type: "number", value: 42 } }] };
      }
      if (method === "Debugger.resume") post("Debugger.resumed");
      socket.send(JSON.stringify({ id, result }));
    });
  });
  t.after(async () => {
    try {
      fixture.failDetach = false;
      for (const session of (await arkDebug({ op: "status" })).sessions)
        await arkDebug({ op: "stop", session_id: session.session_id }, undefined, undefined, AbortSignal.timeout(2000));
    } finally {
      for (const socket of server.clients) socket.terminate();
      await new Promise(resolve => server.close(resolve));
      delete globalThis.__ark;
    }
  });
  const debug = args => arkDebug(args, "phone", undefined, AbortSignal.timeout(3000));
  const session = await debug({ op: "attach", bundle: "example.app" });
  assert.equal(session.state, "running");
  assert.equal(session.cleanup.op, "stop");
  fixture.call = (op, args = {}) => debug({ op, session_id: session.session_id, ...args });
  fixture.follow = instruction => {
    assert.equal(instruction.tool, "code");
    assert.equal(instruction.action, "debug");
    assert.equal(instruction.session_id, session.session_id);
    return debug(instruction);
  };
  return fixture;
}

test("ArkTS guidance follows a real pause through stack, variables, removal, confirmed resume and cleanup", async t => {
  const f = await attach(t);
  const bp = await f.call("break_add", { file: f.file, line: 7 });
  assert.equal(bp.binding, "bound");
  assert.equal(bp.hits, 0);
  assert.equal(bp.next.op, "events");
  assert.equal(bp.next.line, 1);
  await assert.rejects(f.call("vars"), { code: "CONFLICT" });
  const waiting = f.follow(bp.next);
  f.pause();
  const events = await waiting;
  assert.equal(events.pause.breakpoint_id, bp.breakpointId);
  assert.equal(events.pause.event_id, events.events[0].id);
  const stack = await f.follow(events.next);
  assert.equal(stack.frames[0].line, 7);
  const vars = await f.follow(stack.next);
  assert.equal(vars.variables[0].properties[0].value.value, 42);
  assert.equal((await f.call("vars", { symbol: "probe.value" })).value.value, 42);
  const remove = await f.follow(vars.remove_breakpoint);
  const resumed = await f.follow(remove.next);
  assert.ok(resumed.confirmed && resumed.state === "running");
  assert.equal((await f.call("resume")).command_sent, false);
  const stop = await f.follow(resumed.next);
  assert.ok(stop.stopped);
  assert.equal(stop.breakpoints_before_stop, 0);
  assert.equal(f.detached, 1);
  assert.equal(f.forwards, 0);
  assert.equal(f.methods.filter(m => m === "Debugger.resume").length, 1);
  await assert.rejects(f.call("status"), { code: "NOT_FOUND" });
});

test("a delayed binding is not a hit, a changed paused frame invalidates properties and cleanup failure stays visible", async t => {
  const f = await attach(t);
  f.unbound = true;
  const bp = await f.call("break_add", { file: f.file, line: 7 });
  assert.equal(bp.binding, "pending");
  f.post("Debugger.breakpointResolved", { breakpointId: "bp", location: { lineNumber: 6 } });
  await f.call("events", { query: "Debugger.breakpointResolved", wait: 1000 });
  const entry = (await f.follow(bp.next)).breakpoints[0];
  assert.equal(entry.locations[0].lineNumber, 6);
  assert.equal(entry.hits, 0);
  f.pause();
  await f.call("events", { query: "Debugger.paused", wait: 1000 });
  f.resumeDuringRead = true;
  await assert.rejects(f.call("vars"), error => error.code === "CONFLICT" && error.details.next.op === "status");
  const history = await f.call("events", { query: "Debugger.paused" });
  assert.equal(history.next.op, "status");
  assert.equal(history.pause, undefined);
  f.failDetach = true;
  await assert.rejects(f.call("stop"), { code: "DEVICE_CLEANUP_FAILED" });
  f.failDetach = false;
  assert.equal((await f.call("stop")).stopped, true);
  assert.equal(f.forwards, 0);
  assert.equal(f.detached, 1);
});

test("an early resolution counts as a binding and detach alone does not claim an explicit resume", async t => {
  const f = await attach(t);
  f.unbound = f.resolveEarly = true;
  const bp = await f.call("break_add", { file: f.file, line: 7 });
  assert.equal(bp.binding, "bound");
  assert.equal(bp.hits, 0);
  f.pause();
  await f.follow(bp.next);
  const status = await f.call("status");
  assert.equal(status.next.op, "stack");
  const stopped = await f.follow(status.cleanup);
  assert.equal(stopped.state_before_stop, "paused");
  assert.equal(f.methods.includes("Debugger.resume"), false);
  assert.equal(f.detached, 1);
});
