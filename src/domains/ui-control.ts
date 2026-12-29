import { hash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { activeControls, coordinationDirectory, reserveControl, withResources, type ControlPart, type DeviceAccess } from "../core/coordination.js";
import { deviceWaitHint } from "../core/limits.js";
import { processIsGone } from "../core/pid.js";
import { invariant, ToolError } from "../core/errors.js";
import { claimedDevice, hdc, shell } from "./device.js";

// A single exclusive link is atomic, including if HDC disconnects halfway
// through a command. The value is a random proof, never a path to follow.
const link = "/data/local/tmp/deveco-mcp-control";
const free = `[ ! -L ${link} ] && [ ! -e ${link} ]`;
const owns = (id: string) => `[ "$(readlink -q ${link})" = "${id}" ]`;
const bound = new Map<string, string>();

/** Only a read-only status query may resolve an in-flight, locally owned task. */
export function controlId(target: string) {
  const id = bound.get(target);
  invariant(id, "NOT_FOUND", "No current session for this exact connection in this MCP process");
  return id;
}

export function controlTarget(id: string, requested?: string) {
  const target = [...bound].find(([, owner]) => id === owner)?.[0];
  invariant(target, "NOT_FOUND", "Control session expired or belongs to another process");
  invariant(!requested || requested === target, "CONFLICT", "Use the session's original connection");
  return target;
}

/** Called under the ordinary device reservation, including for legacy writers. Only
 * query the requested transport. Two serials can designate the same physical device. */
export async function guardControl(target: string, name: string, input: Record<string, unknown>, signal: AbortSignal,
  live: Awaited<ReturnType<typeof activeControls>>, access?: DeviceAccess) {
  if (name === "ui" && access === "device.read") return;
  if (bound.has(target) && bound.get(target) === input.session_id &&
      (name === "job:ui_frame" || name === "browser" || input.smart && (name === "ui" || name === "job:flow_replay"))) return;
  // A resource wait must not report an alias as available before a pending
  // controller has installed its marker. Inputs never queue behind it.
  if (!live.length) return;
  const owner = live.find(x => x.resource === "ui-control:" + target) ?? live.find(x => x.operation !== "ui.session" && !(access && x.opening));
  const resource = "device:" + target;
  const next = deviceWaitHint(resource);
  if (owner) {
    const owner_alive = !processIsGone(Number(owner.pid));
    throw new ToolError("RESOURCE_BUSY", "A smart task controls this device. Use its session or wait for it to finish.",
      { resource, control: owner.resource, pid: owner.pid, owner_alive, action_sent: false, ...(owner_alive && { next }) });
  }
  const r = await shell(target, [`${free} && echo FREE`], signal, 4000);
  invariant(r.code === 0 && !r.truncated && !r.stderr.trim() && r.stdout.trim() === "FREE", "RESOURCE_BUSY",
    "Cannot prove that this connection is independent of an active control session", { resource, next, action_sent: false });
}

/** Wait for both ordinary writers and smart control. Never queue or replay an input. */
export async function waitForDevice(resource: string, wait: number, signal: AbortSignal) {
  const target = /^device:([^\s\x00-\x1f]{1,256})$/.exec(resource)?.[1];
  invariant(target && wait > 0, "INVALID_INPUT", "Use device:<exact connection> with a positive wait in ms");
  const start = performance.now();
  const budget = AbortSignal.any([signal, AbortSignal.timeout(wait)]);
  const receipt = () => ({ resource, target, elapsed_ms: Math.round(performance.now() - start), action_sent: false });
  let blocker: Record<string, unknown> | undefined;
  try {
    for (;;) {
      budget.throwIfAborted();
      try {
        const foreground = await withResources([resource], "job.resources", async () => {
          blocker = undefined;
          const before = await activeControls(budget);
          await guardControl(target, "job", { action: "resources" }, budget, before);
          const { listTargets } = await import("./device.js");
          invariant((await listTargets(budget)).includes(target), "DEVICE_UNAVAILABLE",
            "Original connection is unavailable. Do not substitute another device.", { resource, action_sent: false });
          const { appControl } = await import("./device-controls.js");
          const result = await appControl(target, { operation: "foreground" }, budget);
          // Another transport may have claimed this phone during the foreground read.
          invariant((await activeControls(budget)).every(row => before.some(prior => prior.token === row.token)),
            "RESOURCE_BUSY", "Device control changed during the check", { resource, action_sent: false });
          return result;
        }, budget, { deviceAccess: "device.read" });
        budget.throwIfAborted();
        return { ...foreground, ...receipt(), available: true, next: { tool: "ui", action: "observe", target },
          hint: "Snapshot only. Confirm the intended foreground and observe again before input. Do not reuse coordinates." };
      } catch (e) {
        if (!(e instanceof ToolError && e.code === "RESOURCE_BUSY")) throw e;
        blocker = e.details;
        if (blocker?.owner_alive === false) return { ...receipt(), available: false, reason: "owner_exited", blocker,
          hint: "Inspect effects and job resources before reconciling the dead owner's exact reservation." };
        await delay(Math.min(600, 150 + performance.now() - start), undefined, { signal: budget });
      }
    }
  } catch (e) {
    signal.throwIfAborted();
    if (!budget.aborted) throw e;
    return { ...receipt(), available: false, reason: "timeout", blocker,
      hint: "Availability or foreground unconfirmed. Inspect job resources. No input was queued." };
  }
}

export class DeviceClaim {
  private reservation?: Awaited<ReturnType<typeof reserveControl>>;
  private get marker() {
    invariant(this.reservation, "CONFLICT", "Device control is not reserved");
    return this.reservation.marker;
  }
  private state: "none" | "requested" | "claimed" | "releasing" = "none";

  get decoderDirectory() { return decoderDirectory(this.marker); }

  constructor(readonly target: string, private readonly id: string) {}

  async open(signal: AbortSignal) {
    const reservation = await reserveControl(this.target);
    this.reservation = reservation;
    try {
      signal.throwIfAborted();
      // A disconnected transport may lose the receipt after creating the marker.
      this.state = "requested";
      const r = await shell(this.target, [
        `ln -sT ${this.marker} ${link} && echo CLAIMED`,
      ], undefined, 6000);
      invariant(r.stdout.trim() === "CLAIMED" && r.code === 0 && !r.truncated && !r.stderr.trim(), "RESOURCE_BUSY",
        "Could not establish exclusive device identity. Inspect any earlier session before continuing.", { action_sent: false });
      this.state = "claimed";
    } finally { await reservation.settle(this.state === "claimed"); }
    bound.set(this.target, this.id);
    signal.throwIfAborted();
  }

  run<T>(work: () => Promise<T>) {
    const check = owns(this.marker);
    return this.reservation!.run(() => claimedDevice.run({ target: this.target, check }, work));
  }

  async verify(signal?: AbortSignal, timeoutMs = 4000) {
    const r = await shell(this.target, [`${owns(this.marker)} && date +%s%3N`], signal, Math.min(4000, timeoutMs));
    invariant(r.code === 0 && !r.truncated && !r.stderr.trim() && /^\d{13}$/.test(r.stdout.trim()),
      "UI_DEVICE_CHANGED", "Cannot confirm the original device and its clock", { action_sent: false });
    return Number(r.stdout.trim());
  }

  async close() {
    if (this.state === "requested") {
      const check = await shell(this.target, [`if ${owns(this.marker)}; then echo OWNED; else echo OTHER; fi`], undefined, 5000);
      invariant(check.code === 0 && !check.truncated && !check.stderr.trim() && /^(OWNED|OTHER)$/.test(check.stdout.trim()),
        "DEVICE_CLEANUP_FAILED", "Cannot confirm the interrupted device reservation");
      this.state = check.stdout.trim() === "OWNED" ? "claimed" : "none";
    }
    if (this.state === "claimed") {
      const parts = await this.reservation!.parts();
      if (parts.length) await cleanupParts(this.target, this.marker, parts);
      this.state = "releasing";
    }
    if (this.state === "releasing") {
      await releaseMarker(this.target, this.marker);
      this.state = "none";
    }
    if (this.reservation) {
      await this.reservation.release();
      this.reservation = undefined;
    }
    if (bound.get(this.target) === this.id) bound.delete(this.target);
  }
}

// Use a distinct local name. Never expose the device proof in Chrome's arguments.
function decoderDirectory(marker: string) {
  return path.join(coordinationDirectory(), "decoder-" + hash("sha256", marker).slice(0, 32));
}

export async function clearDecoder(dir: string) {
  const profile = path.join(dir, "profile");
  // On Unix, Chromium's singleton symlink survives an abrupt shutdown.
  // A live owner must finish before its private directory can be removed.
  const lock = await fs.promises.readlink(path.join(profile, "SingletonLock")).catch(e => {
    if (e.code !== "ENOENT") throw e;
  });
  if (lock) {
    const pid = Number(/-(\d+)$/.exec(lock)?.[1]);
    invariant(pid > 0 && processIsGone(pid), "DEVICE_CLEANUP_FAILED", "Private decoder has not exited", { pid });
  }
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
}

async function releaseMarker(target: string, marker: string) {
  // Recheck on the phone. A lost release receipt can be confirmed by absence,
  // but a new owner's link must never be removed.
  const r = await shell(target, [
    `if ${owns(marker)}; then rm ${link} && echo RELEASED; elif ${free}; then echo RELEASED; fi`,
  ], undefined, 5000);
  invariant(r.code === 0 && !r.truncated && !r.stderr.trim() && r.stdout.trim() === "RELEASED",
    "DEVICE_CLEANUP_FAILED", "The original device did not confirm control release", { link });
}

/** Recovery of an interrupted owner. A matching serial alone is insufficient,
 * particularly for a recycled Wi-Fi address. Never create a driver or send input. */
export async function reconcileControl(target: string, id: string, parts: ControlPart[]) {
  invariant(/^[a-f0-9]{32}$/.test(id), "STATE_CORRUPT", "Unknown device marker");
  const check = await shell(target, [`if ${owns(id)}; then echo OWNED; elif ${free}; then echo FREE; fi`], undefined, 5000);
  invariant(check.code === 0 && !check.truncated && !check.stderr.trim(), "DEVICE_CLEANUP_FAILED", "Cannot verify device control");
  if (!parts.length && check.stdout.trim() === "FREE") return;
  invariant(check.stdout.trim() === "OWNED", "UI_DEVICE_CHANGED", "Original control marker missing. No cleanup attempted.");
  await cleanupParts(target, id, parts);
  await releaseMarker(target, id);
}

async function cleanupParts(target: string, marker: string, parts: ControlPart[]) {
  await claimedDevice.run({ target, check: owns(marker) }, async () => {
    const { stopAgent, cleanupDevice } = await import("./device-resources.js");
    for (const { part, name, local, endpoint } of parts) {
      if (part === "press") {
        invariant(name && /^deveco-press-[a-f0-9]{24}$/.test(name), "STATE_CORRUPT", "Unexpected press receipt");
        const dir = "/data/local/tmp/" + name;
        const up = await shell(target, [
          `if [ ! -e ${dir} ]; then echo FREE; elif [ "$(cat ${dir}/released)" = UP ]; then rm -f ${dir}/pid ${dir}/released && rmdir ${dir} && echo FREE; fi`,
        ], undefined, 5000);
        invariant(up.code === 0 && up.stdout.trim() === "FREE" && !up.truncated && !up.stderr.trim(),
          "EFFECT_UNCERTAIN", "Cannot verify touch release. Check the phone and the original press receipt.", { dir });
        continue;
      }
      const screen = part === "screen";
      invariant(screen || part === "agent", "STATE_CORRUPT", "Unexpected control resource");
      let port;
      if (local !== null) {
        invariant(Number.isInteger(local) && local > 0 && local <= 65535 && endpoint && (screen ?
          endpoint === "localabstract:scrcpy_grpc_socket" : ["localabstract:uitest_socket", "tcp:8012"].includes(endpoint)),
        "STATE_CORRUPT", "Unexpected control forward");
        const list = await hdc(["fport", "ls"], undefined, 5000);
        invariant(list.code === 0 && !list.truncated && !list.stderr.trim() && !/fail|error/i.test(list.stdout),
          "DEVICE_CLEANUP_FAILED", "Cannot verify HDC forward");
        const matches = list.stdout.trim().split(/\r?\n/).map(line => line.trim().split(/\s+/))
          .filter(row => row[1] === "tcp:" + local);
        if (matches.length) {
          invariant(matches.length === 1 && matches[0]![0] === target && matches[0]![2] === endpoint && matches[0]![3] === "[Forward]",
            "DEVICE_CLEANUP_FAILED", "Forward ownership changed. Left untouched.", { local, endpoint });
          port = { local, endpoint };
        }
      }
      if (name) await stopAgent(target, name, screen ? (await import("./mirror-device.js")).profile : undefined);
      await cleanupDevice(target, { files: name ? ["/data/local/tmp/" + name] : undefined, port });
    }
  });
  await clearDecoder(decoderDirectory(marker));
}
