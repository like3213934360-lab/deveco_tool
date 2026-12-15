import { recordPart } from "../core/coordination.js";
import { count } from "../core/metrics.js";
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import net from "node:net";
import { once } from "node:events";
import path from "node:path";
import { assetRoot } from "../core/config.js";
import { errorResult, invariant, ToolError } from "../core/errors.js";
import { fileTransferCompleted, JsonObjectBoundary } from "../core/files.js";
import { hdc, shell } from "./device.js";
import { cleanupDevice, installForward, localPort } from "./device-resources.js";

export type AgentCall = (api: string, self: string, args: unknown[]) => Promise<unknown>;

interface Session {
  target: string;
  socket?: net.Socket;
  driver?: string;
  port?: { local: number; endpoint: string };
  remote?: string;
  agent?: string;
  completed: number;
}
const sessions = new AsyncLocalStorage<Session>();

export interface BatchStatus {
  passed: boolean;
  failed_step?: number;
  /** First unexecuted step; inspect any observation failure before continuing. */
  stopped_at?: number;
  error?: { code: string; message: string; details?: Record<string, unknown> };
  observation_error?: ReturnType<typeof errorResult>;
}

/** Sequential actions in a batch share one connection. No device work until the first native action. */
export async function withAgentSession<T extends void | BatchStatus>(target: string, run: (session: Session) => Promise<T>): Promise<T> {
  const active = sessions.getStore();
  if (active?.target === target) return run(active);
  const session: Session = { target, completed: 0 };
  let failure: unknown;
  try {
    const result = await sessions.run(session, run, session);
    if (result && !result.passed) {
      failure = new ToolError(result.error?.code ?? "ASSERTION_FAILED", result.error?.message ?? "Batch assertion failed",
        { ...result.error?.details, failed_step: result.failed_step, stopped_at: result.stopped_at, observation_error: result.observation_error });
    }
    return result;
  } catch (error) { failure = error; throw error; }
  finally { await releaseSession(session, failure); }
}

async function releaseSession(session: Session, failure?: unknown) {
  const { target } = session;
  const { socket, driver, remote, port, agent, completed } = session;
  // The private process exits below. For a borrowed service, release only our own driver.
  let release;
  if (!agent && socket && !socket.destroyed && driver) {
    try { await agentRpc(socket, "BackendObjectsCleaner", "", [driver], undefined, 3000); }
    catch (error) {
      release = new ToolError("DEVICE_CLEANUP_FAILED", "Could not release the UITest driver",
        { completed, cleanup: errorResult(error), ...(failure ? { original: errorResult(failure) } : { action_completed: completed > 0 }) });
    }
  }
  socket?.destroy();
  if (remote || port || agent) await cleanupDevice(target, {
    files: remote ? [remote] : undefined, port, agent, completed,
    released: key => { session[key === "files" ? "remote" : key] = undefined; },
  }, release ?? failure);
  if (remote || port || agent) await recordPart("agent");
  if (release) throw release;
}

/** A video session has a single owner and at most one in-flight gesture.
 * Keep its native driver across decisions, never across a disconnect. */
export function liveDriver(target: string) {
  const session: Session = { target, completed: 0 };
  return {
    async run<T>(signal: AbortSignal, work: () => Promise<T>) {
      return sessions.run(session, async () => {
        await prepareDriver(session, signal);
        return work();
      });
    },
    close: () => releaseSession(session),
  };
}

const socketProbe = "grep -E '@uitest_socket[[:space:]]*$' /proc/net/unix";
const tcpProbe = "netstat -an | grep -E '[:.]8012[[:space:]].*LISTEN'";

async function connect(session: Session, signal?: AbortSignal) {
  const { target } = session;
  const probe = await shell(target, [
    `m=$(uname -m) || exit 1; case "$m" in aarch64) ${socketProbe} >/dev/null;; x86_64) ${tcpProbe} >/dev/null;; *) exit 2;; esac; echo "$m $?"`,
  ], signal, 10000);
  const match = /^(aarch64|x86_64) ([01])$/.exec(probe.stdout.trim());
  invariant(probe.code === 0 && !probe.truncated && !probe.stderr.trim() && match, "UI_AGENT_START", "Cannot identify the UITest transport",
    { output: (probe.stdout + probe.stderr).slice(-300) });
  const unix = match[1] === "aarch64";
  const endpoint = unix ? "localabstract:uitest_socket" : "tcp:8012";
  // HDC can confirm the forward before a daemon exists. A failed forward leaves no extension behind.
  const port = await localPort();
  await installForward(target, port, endpoint, signal, "UI_AGENT_CONNECTION");
  session.port = { local: port, endpoint };
  await recordPart("agent", undefined, session.port);
  signal?.throwIfAborted();
  if (match[2] === "1") {
    const asset = unix ? "uitest_agent_v1.2.2.so" : "uitest_agent_v1.1.9.x86_64.so";
    const name = `deveco-agent-${crypto.randomBytes(8).toString("hex")}.so`;
    session.remote = "/data/local/tmp/" + name;
    await recordPart("agent", name, session.port);
    const sent = await hdc(["-t", target, "file", "send", path.join(assetRoot, "resources/native/hypium", asset), session.remote], signal, 30000);
    invariant(fileTransferCompleted(sent), "UI_AGENT_START", "Cannot confirm UITest extension transfer");
    session.agent = name;
    // Poll readiness on the device. The start command runs exactly once.
    const start = [
      "uitest start-daemon singleness --extension-name " + name + " || exit 1",
      "i=0",
      `until ${unix ? socketProbe : tcpProbe} >/dev/null; do [ "$?" = 1 ] || exit 2; i=$((i+1)); [ "$i" -lt 50 ] || exit 3; sleep 0.1; done`,
      // The ready service has loaded the extension. Unlink it while this command still owns the device connection.
      "rm -f " + session.remote + " || exit 4",
      "echo AGENT_READY",
    ].join("; ");
    const ready = await shell(target, [start], signal, 10000);
    invariant(ready.code === 0 && !ready.truncated && ready.stdout.trimEnd().endsWith("AGENT_READY")
      && !/\[fail\]|permission denied|error:/i.test(ready.stdout + ready.stderr), "UI_AGENT_START", "UiTest agent did not become ready",
      { output: (ready.stdout + ready.stderr).slice(-400) });
    session.remote = undefined;
  }
  // A per-gesture deadline must never close the shared socket after that gesture has finished.
  const socket = session.socket = net.createConnection({ host: "127.0.0.1", port });
  socket.on("error", () => socket.destroy());
  await once(socket, "connect", { signal });
  return socket;
}

async function driverFor(session: Session, signal?: AbortSignal, rpcMs?: number) {
  signal?.throwIfAborted();
  const socket = session.socket ?? await connect(session, signal);
  const call: AgentCall = (api, self, args) => agentRpc(socket, api, self, args, signal, rpcMs);
  if (!session.driver) {
    const driver = await call("Driver.create", "", []);
    invariant(typeof driver === "string" && /^Driver#\d+$/.test(driver), "UI_AGENT_FAILED", "Invalid driver reference");
    session.driver = driver;
  }
  return { call, driver: session.driver };
}

/** Warm a driver only where multiple reads amortize the daemon startup. */
export function shouldWarmDriver(target: string, steps: number) {
  // A network upload costs more than the two reads it can save on a short sequence.
  return steps >= (target.includes(":") ? 3 : 2);
}

export async function prepareDriver(session: Session, signal: AbortSignal) {
  await driverFor(session, signal);
}

export function hasDriver(target: string) {
  const session = sessions.getStore();
  return session?.target === target && !!session.driver;
}

export function withAgent(target: string, signal: AbortSignal | undefined, fn: (call: AgentCall, driver: string) => Promise<void>, rpcMs?: number) {
  return withAgentSession(target, async session => {
    const { call, driver } = await driverFor(session, signal, rpcMs);
    await fn(call, driver);
    session.completed++;
  });
}

/** Explicit UI quiescence only. The deadline includes driver setup. Waiting never counts as an input. */
export function waitForIdle(target: string, idleMs: number, timeoutMs: number, signal: AbortSignal) {
  return withAgentSession(target, async session => {
    const deadline = performance.now() + timeoutMs;
    const timer = AbortSignal.timeout(timeoutMs);
    const budget = AbortSignal.any([signal, timer]);
    const timeout = () => new ToolError("TIMEOUT", "UITest did not confirm UI idle within the deadline",
      { idle_ms: idleMs, timeout_ms: timeoutMs });
    try {
      const { call, driver } = await driverFor(session, budget, timeoutMs);
      const remaining = Math.floor(deadline - performance.now());
      if (remaining < idleMs) throw timeout();
      const idle = await call("Driver.waitForIdle", driver, [idleMs, remaining]);
      budget.throwIfAborted();
      invariant(typeof idle === "boolean", "UI_AGENT_FAILED", "Invalid UITest idle response");
      if (!idle || performance.now() >= deadline) throw timeout();
    } catch (error) {
      signal.throwIfAborted();
      if (timer.aborted) throw timeout();
      throw error;
    }
  });
}

export async function withGestureAgent(target: string, action: string, perform: (call: AgentCall, driver: string, refs: string[], mark: () => void) => Promise<void>, signal?: AbortSignal, budgetMs = 22000) {
  const timeout = AbortSignal.timeout(budgetMs);
  const budget = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let injected = false;
  try {
    await withAgent(target, budget, async (call, driver) => {
      const refs: string[] = [];
      const clean = () => refs.length ? call("BackendObjectsCleaner", "", [...new Set(refs)]) : undefined;
      try {
        await perform(call, driver, refs, () => { injected = true; });
      } catch (error) {
        // Object IDs are session-local. Closing the socket ends the session and a new connection can reuse the same IDs.
        const disconnected = error instanceof ToolError && (error.code === "UI_AGENT_CLOSED" || error.details?.outcome === "unknown");
        if (!budget.aborted && !disconnected) {
          try { await clean(); }
          catch (cleanup) {
            throw new ToolError("UI_AGENT_FAILED", "Could not release the gesture's UITest objects",
              { action_completed: injected, performed: action, cause: errorResult(error), cleanup: errorResult(cleanup) });
          }
        }
        throw error;
      }
      await clean();
    }, budgetMs);
  } catch (error) {
    if (injected) throw new ToolError("UI_OBSERVATION_FAILED", "Gesture completed before the connection failed",
      { action_completed: true, performed: action, observation_error: errorResult(error) }, "Inspect the UI before repeating this action");
    if (timeout.aborted && !signal?.aborted && !(error instanceof ToolError && error.code === "DEVICE_CLEANUP_FAILED")) {
      const cause = errorResult(error);
      throw new ToolError("TIMEOUT", `UITest ${action} exceeded ${budgetMs} ms`,
        { timeout_ms: budgetMs, outcome: cause.details?.outcome, cause }, cause.hint);
    }
    throw error;
  }
}

export function agentRpc(socket: net.Socket, api: string, self: string, args: unknown[], signal?: AbortSignal, timeoutMs = 15000): Promise<unknown> {
  signal?.throwIfAborted();
  if (socket.destroyed) return Promise.reject(new ToolError("UI_AGENT_CLOSED", "UiTest agent connection is closed; action was not sent"));
  count("agent_calls");
  return new Promise((resolve, reject) => {
    let raw = "", bytes = 0;
    let settled = false;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const frame = new JsonObjectBoundary();
    const done = (error?: Error, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", failed);
      socket.off("close", closed);
      signal?.removeEventListener("abort", aborted);
      error ? reject(error) : resolve(value);
    };
    // After dispatch an absent or malformed reply never proves that the action failed.
    const unconfirmed = (code: string, message: string, cause?: string) => {
      done(new ToolError(code, message, { outcome: "unknown", ...(cause && { cause }) },
        "Inspect the UI before another action; sent actions are never replayed automatically"));
      socket.destroy();
    };
    const timer = setTimeout(() => unconfirmed("UI_AGENT_TIMEOUT", "UiTest agent timed out"), timeoutMs);
    const failed = (error: Error) => unconfirmed("UI_AGENT_CONNECTION", `UiTest agent ${api} disconnected; outcome is unknown`, error.message);
    const closed = () => failed(new Error("socket closed"));
    const aborted = () => unconfirmed("CANCELLED", "UiTest agent call cancelled after dispatch");
    const onData = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 4 * 1024 * 1024) return unconfirmed("UI_AGENT_FAILED", "UITest response exceeds 4 MiB");
      let reply;
      try {
        // Hypium has no length prefix. Frame nested JSON across TCP chunks, then parse exactly once.
        const part = decoder.decode(chunk, { stream: true });
        raw += part;
        const body = raw.trimStart();
        if (!body || (body.startsWith("{") && frame.scan(part) < 0)) return;
        reply = JSON.parse(raw + decoder.decode());
      } catch { return unconfirmed("UI_AGENT_FAILED", "Invalid UITest response"); }
      if (!reply || typeof reply !== "object" || Array.isArray(reply)) unconfirmed("UI_AGENT_FAILED", "Invalid UITest response");
      else if (reply.exception) done(new ToolError("UI_AGENT_FAILED", `${api} failed: ${JSON.stringify(reply.exception).slice(0, 300)}`));
      else if (!Object.hasOwn(reply, "result")) unconfirmed("UI_AGENT_FAILED", "Missing UITest result");
      else done(undefined, reply.result);
    };
    socket.on("data", onData);
    socket.once("error", failed);
    socket.once("close", closed);
    signal?.addEventListener("abort", aborted, { once: true });
    socket.write(JSON.stringify({ module: "com.ohos.devicetest.hypiumApiHelper", method: "callHypiumApi", params: { api, this: self, args, message_type: "hypium" }, request_id: crypto.randomUUID() }), (error) => { if (error) failed(error); });
  });
}
