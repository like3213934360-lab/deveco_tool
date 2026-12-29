import { AsyncLocalStorage } from "node:async_hooks";
import { count } from "../core/metrics.js";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { saveArtifact } from "../core/artifacts.js";
import { invariant, ToolError } from "../core/errors.js";
import { clip, fileTransferCompleted } from "../core/files.js";
import { grepMatcher } from "../core/grep.js";
import { isOperationTarget } from "../core/operations.js";
import { run, type RunResult } from "../core/proc.js";
import { parseDisplays } from "./displays.js";
import { toolCommand } from "../core/toolchain.js";

/**
 * hdc's wording when the -t target is not connected (verified, exit code 0 nonetheless):
 * "[Fail]Not match target founded, check connect-key please".
 */
const TARGET_GONE = /Not match target founded|check connect-key|device offline|\[E001005\]\s*Device not found or connected/i;

export async function hdc(args: string[], signal?: AbortSignal, timeoutMs = 30000, allowFailure = false): Promise<RunResult> {
  count("hdc_calls");
  const result = await run(toolCommand("hdc", args), { signal, timeoutMs, allowFailure, keepBytes: 4 * 1024 * 1024 });
  // A device that disconnects mid-call makes later steps fail with misleading messages
  // (e.g. "layout file transfer failed"): report the real cause.
  // UI JSON can itself contain error messages. Only inspect transport diagnostics.
  if (args[0] === "-t" && (TARGET_GONE.test(result.stderr) ||
    (!/^\s*[\[{]/.test(result.stdout) || /^\s*\[Fail\]/i.test(result.stdout)) && TARGET_GONE.test(result.stdout))) throw gone(args[1]!);
  return result;
}

function gone(target: string) {
  return new ToolError("DEVICE_UNAVAILABLE", `Device ${target} is not connected (it disconnected or was switched off)`, { target },
    "Reconnect the device (USB/Wi-Fi debugging) or start the emulator, then call again; ask the user if it should be a different device");
}

export async function listTargets(signal?: AbortSignal): Promise<string[]> {
  const result = await hdc(["list", "targets"], signal, 10000);
  const text = result.stdout.trim();
  invariant(result.code === 0 && !result.truncated && !result.stderr.trim() && !/^\[(?:fail|error)\]/im.test(text),
    "DEVICE_OUTPUT_INVALID", "Cannot read the connected device list", { code: result.code, output: clip(result.stderr || text, 300) });
  return !text || /^\[Empty\]$/i.test(text) ? [] : text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

// Filter on the device. Only the named public properties cross the connection.
const identityKeys = ["const.product.model", "const.product.name", "const.ohos.apiversion", "const.product.devicetype", "ohos.qemu.hvd.name"];
const detailKeys = ["const.product.software.version", "const.ohos.fullname", "const.product.cpu.abilist"];

async function identity(target: string, detailed: boolean, signal?: AbortSignal) {
  const keys = detailed ? [...identityKeys, ...detailKeys] : identityKeys;
  const pattern = keys.join("|").replaceAll(".", "[.]");
  const command = "param get | grep -E '^[[:space:]]*(" + pattern + ")[[:space:]]*='";
  const result = await shell(target, [command], signal, 10000);
  signal?.throwIfAborted();
  invariant(result.code === 0 && !result.truncated && !result.stderr.trim(),
    "DEVICE_OUTPUT_INVALID", "Device identity query failed", { target, code: result.code, error: clip(result.stderr, 300) });
  const values = new Map<string, string>();
  for (const line of result.stdout.trim().split(/\r?\n/)) {
    const [, key, value] = /^([\w.]+)\s*=\s*(.+)$/.exec(line.trim()) ?? [];
    invariant(key && keys.includes(key) && !values.has(key) && value,
      "DEVICE_OUTPUT_INVALID", "Malformed or duplicate device parameter", { target });
    values.set(key, value);
  }
  const [model, name, api, device_type, emulator, software, os, abi] = keys.map(key => values.get(key));
  invariant(model && device_type && api && /^\d+$/.test(api), "DEVICE_OUTPUT_INVALID", "Missing device model, type or API level", { target });
  return { target, model, name, api_level: Number(api), device_type, emulator: emulator ? { name: emulator } : undefined, software, os, abi };
}

export async function deviceSummary(target: string, signal?: AbortSignal) {
  const { model, name, api_level, device_type, emulator } = await identity(target, false, signal);
  return { target, model, name: emulator?.name ?? name, api_level, device_type,
    emulator: !!emulator || /^127\.0\.0\.1:|^localhost:/.test(target) };
}

/**
 * Resolve the device: an explicit serial or device name (like devecocli --device), or the only
 * connected one. With several devices and no target, never pick one: the user decides, so the error
 * lists every device (and whether it matches the project's deviceTypes when a project is given).
 */
export async function resolveTarget(target: string | undefined, signal?: AbortSignal, projectDeviceTypes?: string[]): Promise<string> {
  signal?.throwIfAborted();
  if (target && isOperationTarget(target)) return target;
  const targets = await listTargets(signal);
  if (target) {
    if (targets.includes(target)) return target;
    const summaries = await Promise.all(targets.map((t) => deviceSummary(t, signal)));
    const want = target.trim().toLowerCase();
    const byName = summaries.filter((s) => [s.name, s.model].some((n) => n?.toLowerCase() === want));
    invariant(byName.length <= 1, "DEVICE_AMBIGUOUS", `Several connected devices are named ${target}; pass the serial`, { devices: byName });
    invariant(byName.length === 1, "DEVICE_UNAVAILABLE", `Device ${target} is not connected`, { connected: summaries },
      "Pass target as one of the connected serials or names");
    return byName[0]!.target;
  }
  invariant(targets.length > 0, "DEVICE_UNAVAILABLE", "No HarmonyOS device or emulator is connected", undefined,
    "Connect a device (USB debugging on) or start an emulator (emulator tool / DevEco Studio)");
  if (targets.length === 1) return targets[0]!;
  const summaries = await Promise.all(targets.map((t) => deviceSummary(t, signal)));
  const types = projectDeviceTypes?.map((t) => (t === "default" ? "phone" : t.toLowerCase()));
  const devices = summaries.map((s) => ({
    ...s,
    ...(types ? { matches_project: !!s.device_type && types.includes(s.device_type === "default" ? "phone" : s.device_type.toLowerCase()) } : {}),
  }));
  throw new ToolError("DEVICE_AMBIGUOUS", `${targets.length} devices are connected and no target was given`, { devices },
    "Do not choose on your own: ask the user which device to use (list name, real device or emulator), then call again with target=<serial>");
}

/** A smart operation must not send shell input to a replacement at the same address. */
export const claimedDevice = new AsyncLocalStorage<{ target: string; check: string }>();

export async function shell(target: string, command: string[], signal?: AbortSignal, timeoutMs = 30000) {
  const claim = claimedDevice.getStore();
  if (claim) {
    invariant(claim.target === target, "UI_DEVICE_CHANGED", "Connection does not belong to this operation");
    // HDC quotes each argument of multi-part commands. Pass the guard and script as a single argument.
    const body = command.length === 1 ? command[0] : command.map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(" ");
    command = [`${claim.check} || { echo DEVECO_DEVICE_CHANGED; exit 1; }; ${body}`];
  }
  const result = await hdc(["-t", target, "shell", ...command], signal, timeoutMs, true);
  invariant(!claim || result.stdout.trim() !== "DEVECO_DEVICE_CHANGED", "UI_DEVICE_CHANGED",
    "Original phone could not be verified. Command withheld.", { action_sent: false });
  return result;
}

export async function readDisplays(target: string, signal?: AbortSignal) {
  const result = await shell(target, ["hidumper", "-s", "DisplayManagerService", "-a", "-a"], signal, 10000);
  invariant(result.code === 0 && !result.truncated && !result.stderr && !/permission denied|\\[fail\\]/i.test(result.stdout),
    "DEVICE_OUTPUT_INVALID", "DisplayManager query failed", { code: result.code, output: clip(result.stderr || result.stdout, 300) });
  return parseDisplays(result.stdout);
}

export async function deviceScreen(target: string, signal?: AbortSignal, id = 0) {
  const display = (await readDisplays(target, signal)).find(d => d.id === id);
  invariant(display, "EVIDENCE_MISSING", `Display ${id} is not available`);
  return { screen: { width: display.width, height: display.height }, density: display.vpr ?? undefined };
}

export async function deviceInfo(target: string, signal?: AbortSignal, display?: number) {
  const [info, { screen }] = await Promise.all([identity(target, true, signal), deviceScreen(target, signal, display)]);
  return { ...info, screen };
}

/* ------------------------------ install / launch ------------------------------ */

interface InstallOptions { user?: number; install_timeout?: number; bundle?: string }
export function validatePackages(packages: string[], options: InstallOptions = {}) {
  invariant(packages.length > 0, "INVALID_INPUT", "No packages to install");
  invariant(options.install_timeout === undefined || Number.isInteger(options.install_timeout) && options.install_timeout >= 180 && options.install_timeout <= 600, "INVALID_INPUT", "bm install wait must be 180..600 seconds");
  for (const pkg of packages) {
    invariant(path.isAbsolute(pkg) && /\.(hap|hsp)$/i.test(pkg), "INVALID_INPUT", "Use absolute HAP/HSP file paths", { file: pkg });
    invariant(fs.statSync(pkg, { throwIfNoEntry: false })?.isFile(), "NOT_FOUND", `Package not found: ${pkg}`);
  }
  invariant(new Set(packages.map((p) => path.basename(p).toLowerCase())).size === packages.length, "INVALID_INPUT", "Duplicate package basenames would overwrite each other on device");
}
export async function install(target: string, packages: string[], signal: AbortSignal, replace = true, options: InstallOptions = {}) {
  validatePackages(packages, options);
  if (packages.length === 1 && options.user === undefined && options.install_timeout === undefined) {
    const result = await hdc(["-t", target, "install", ...(replace ? ["-r"] : []), packages[0]!], signal, 300000, true);
    confirmInstall(result, target, packages, options.bundle);
    return { installed: packages.map((p) => path.basename(p)), method: "hdc install" };
  }
  // Multi-HAP/HSP apps must be installed atomically in one bm call.
  const dir = `/data/local/tmp/deveco-${crypto.randomBytes(8).toString("hex")}`;
  const { checkedCommand } = await import("./device-controls.js");
  let failure: unknown;
  try {
    await checkedCommand(target, ["mkdir", "-p", dir], signal);
    for (const [index, pkg] of packages.entries()) {
      const sent = await hdc(["-t", target, "file", "send", pkg, `${dir}/${index}${path.extname(pkg)}`], signal, 300000, true);
      invariant(fileTransferCompleted(sent), "PROCESS_FAILED", `Transfer failed for ${path.basename(pkg)}`, { output: clip(sent.stdout + sent.stderr, 500) });
    }
    const result = await shell(target, ["bm", "install", "-p", dir, ...(replace ? ["-r"] : []),
      ...(options.user !== undefined ? ["-u", String(options.user)] : []), ...(options.install_timeout !== undefined ? ["-w", String(options.install_timeout)] : [])], signal, Math.max(300000, (options.install_timeout ?? 0) * 1000 + 10000));
    confirmInstall(result, target, packages, options.bundle);
    return { installed: packages.map((p) => path.basename(p)), user: options.user, method: "bm install" };
  } catch (error) { failure = error; throw error;
  } finally {
    try { await checkedCommand(target, ["rm", "-rf", dir], AbortSignal.timeout(15000)); }
    catch (error) { throw new ToolError("DEVICE_CLEANUP_FAILED", "Owned package staging cleanup failed once; no automatic retry", { path: dir, cause: String(error), original: failure ? String(failure) : undefined }); }
  }
}

const installHints: [RegExp, string][] = [
  [/9568265|install param error/i, "Use files for HAPs and intra-app HSPs from one app together. Inter-app HSP installation is not supported for third-party applications."],
  [/sign info inconsistent/i, "Compare the installed and incoming signing identities. Preserve app data. Uninstalling requires explicit authorization."],
  [/9568332|version.*(downgrade|lower)/i, "Check the installed version and incoming versionCode. Preserve app data. Uninstalling requires explicit authorization."],
  [/9568289|9568297|incompatible|apiVersion|compatible|older sdk version/i, "Device API level is lower than the app's compatibleSdkVersion. Lower compatibleSdkVersion (project create compatible_api) or use a newer device image (doctor shows the compatibility check)."],
  [/9568305|dependent module does not exist|HSP/i, "A shared module (HSP) the app depends on is missing. Build and install it together (run action=deploy installs all packages)."],
  [/9568278|bundleName.*(different|inconsistent)/i, "Packages have different bundle names; install packages from one app together."],
];
const packageFailure = /\[fail\]|\bfailed\b|\berror:|permission denied/i;
const signingFailure = /\b(?:invalid|missing|no)\s+signature\b|\bsignature\s+(?:(?:verif\w*|check)\s+)?(?:is\s+)?(?:invalid|missing|not\s+(?:found|trusted)|fail\w*)\b/i;
function confirmInstall(result: RunResult, target: string, packages: string[], bundle?: string) {
  const text = (result.stdout + "\n" + result.stderr).trim();
  invariant(text && !result.truncated, "INSTALL_FAILED", "No complete installation receipt",
    { outcome: "unknown", exit_code: result.code }, "Check the installed package on the selected device before another install");
  // A success line and unrelated codes can precede a signing rejection on stderr.
  let code: string | undefined;
  for (const match of text.matchAll(/\b(?:error[ _-]?code|code|error)\b["']?\s*[:=]?\s*["']?(\d{7,8})\b/gi)) {
    code ??= match[1];
    if (match[1] === "9568322") { code = match[1]; break; }
  }
  const success = /\binstall bundle successfully\b/i.test(text);
  if (code === "9568322" || signingFailure.test(text)) {
    // A rejection cannot establish which package or signing condition caused it.
    const next = { tool: "sign", action: "verify", file: packages[0], target, ...(bundle && { bundle }) };
    throw new ToolError("INSTALL_FAILED", "Device reported a signing failure" + (code ? " (" + code + ")" : ""),
      { outcome: success ? "unknown" : "rejected", device_code: code, exit_code: result.code, next,
        ...(packages.length > 1 && { remaining_packages: packages.slice(1) }) },
      "Verify each package on this same target before retrying. Compare bundle, profile validity and debug device membership. Do not switch devices, uninstall or replace signing automatically.");
  }
  if (result.code === 0 && success && !packageFailure.test(text)) return;
  const hint = installHints.find(([pattern]) => pattern.test(text))?.[1];
  throw new ToolError("INSTALL_FAILED", `Install failed${code ? ` (${code})` : ""}`, { output: clip(text.trim(), 1500) }, hint);
}

/** Like devecocli: success, "not installed" (not an error), or a real failure (error). */
export async function uninstall(target: string, bundle: string, signal?: AbortSignal) {
  const result = await hdc(["-t", target, "uninstall", bundle], signal, 60000, true);
  const text = `${result.stdout}\n${result.stderr}`;
  invariant(text.trim() && !result.truncated, "UNINSTALL_FAILED", "No complete uninstall receipt",
    { outcome: "unknown", exit_code: result.code }, "Check whether the package is still installed");
  if (result.code === 0 && /\buninstall bundle successfully\b/i.test(text) && !packageFailure.test(text)) return { bundle, uninstalled: true };
  if (/uninstall missing installed bundle|9568386|not installed|does not exist/i.test(text)) return { bundle, uninstalled: false, reason: "not_installed" };
  throw new ToolError("UNINSTALL_FAILED", `Uninstall of ${bundle} failed`, { output: clip(text.trim(), 500) },
    "The app may be protected or in use; check the output, stop it with run action=stop and retry");
}

function requireBundle(bundle: string) {
  invariant(/^[\w][\w.]*$/.test(bundle), "INVALID_INPUT", "Invalid bundle name");
}

export async function forceStop(target: string, bundle: string, signal?: AbortSignal) {
  requireBundle(bundle);
  const result = await shell(target, ["aa", "force-stop", bundle], signal);
  invariant(result.code === 0 && !result.truncated && !result.stderr && result.stdout.trim() === "force stop process successfully.",
    "DEVICE_COMMAND_FAILED", "Ability manager did not confirm stop", { output: clip(result.stdout + result.stderr, 400) });
}

export function wantArgs(want?: { uri?: string; action?: string; parameters?: Record<string, string | number | boolean> }) {
  const quote = (v: string) => "'" + v.replaceAll("'", "'\\''") + "'";
  const args: string[] = [];
  for (const [flag, value] of [["-U", want?.uri], ["-A", want?.action]]) if (value) { invariant(!/[\0\r\n]/.test(value), "INVALID_INPUT", "Invalid Want value"); args.push(flag!, quote(value)); }
  for (const [key, value] of Object.entries(want?.parameters ?? {})) {
    invariant(/^[\w.:-]{1,128}$/.test(key), "INVALID_INPUT", "Invalid Want parameter key");
    invariant(typeof value !== "number" || (Number.isSafeInteger(value) && value >= -2147483648 && value <= 2147483647), "INVALID_INPUT", "Want integers must fit int32");
    invariant(!/[\0\r\n]/.test(String(value)), "INVALID_INPUT", "Invalid Want parameter value");
    args.push(typeof value === "boolean" ? "--pb" : typeof value === "number" ? "--pi" : "--ps", quote(key), quote(String(value)));
  }
  return args;
}
export async function launch(target: string, bundle: string, ability: string, module: string | undefined, signal?: AbortSignal,
  options: { restart?: boolean; want?: Parameters<typeof wantArgs>[0] } = {}) {
  requireBundle(bundle);
  invariant([ability, ...(module === undefined ? [] : [module])].every(v => /^[\w][\w.-]*$/.test(v)),
    "INVALID_INPUT", "Invalid ability or module name");
  const start = ["aa", "start", "-b", bundle, "-a", ability, ...(module ? ["-m", module] : []), ...wantArgs(options.want)].join(" ");
  // aa can exit zero on error and omit its output when piped. Check each direct receipt.
  if (options.restart) await forceStop(target, bundle, signal);
  const result = await shell(target, [start], signal);
  const text = (result.stdout + result.stderr).trim();
  invariant(result.code === 0 && !result.truncated && !result.stderr && text === "start ability successfully.",
    "LAUNCH_FAILED", `Launch failed: ${clip(text, 400)}`, undefined,
    /10106102|screen is locked/i.test(text) ? "The device screen is locked (a passcode cannot be entered remotely): ask the user to unlock the device, then launch again"
      : /10104001|not exist|does not exist/i.test(text) ? "Ability or bundle not installed — deploy first" : undefined);
  return { launched: true, bundle, ability };
}

/** Ask the platform to resolve a registered URI within this bundle. */
export async function launchDeepLink(target: string, bundle: string, uri: string, signal: AbortSignal) {
  invariant(/^[\w.]+$/.test(bundle), "INVALID_INPUT", "A valid session bundle is required");
  const result = await shell(target, ["aa", "start", "-b", bundle, ...wantArgs({ uri, action: "ohos.want.action.viewData" })], signal, 15000);
  const output = result.stdout + result.stderr;
  invariant(result.code === 0 && !result.truncated && /start ability successfully/i.test(output), "LAUNCH_FAILED", "The system rejected the deep link for this bundle",
    { bundle, platform_code: /\b\d{8}\b/.exec(output)?.[0] });
}

interface BundleInfo {
  name?: string; versionCode?: number; versionName?: string; entryModuleName?: string;
  installTime?: number; updateTime?: number;
  applicationInfo?: { accessTokenId?: number; appProvisionType?: string; debug?: boolean };
  hapModuleInfos?: { name?: string; moduleName?: string; mainElementName?: string; mainAbility?: string;
    deviceTypes?: string[]; abilityInfos?: { name?: string }[] }[];
}

export function parseBundleInfo(output: string): BundleInfo {
  const start = output.indexOf("{");
  invariant(start >= 0, "DEVICE_OUTPUT_INVALID", "Bundle manager returned no JSON object");
  let data: BundleInfo;
  try { data = JSON.parse(output.slice(start)); }
  catch { throw new ToolError("DEVICE_OUTPUT_INVALID", "Bundle manager returned invalid JSON"); }
  invariant(data && typeof data === "object" && !Array.isArray(data), "DEVICE_OUTPUT_INVALID", "Expected bundle object");
  const modules = data.hapModuleInfos;
  invariant(modules === undefined || Array.isArray(modules) && modules.every(m => m && typeof m === "object" && !Array.isArray(m)),
    "DEVICE_OUTPUT_INVALID", "Bundle manager returned invalid module information");
  return data;
}

export async function bundleDump(target: string, bundle: string, signal?: AbortSignal) {
  requireBundle(bundle);
  return bundleResult(bundle, await shell(target, ["bm", "dump", "-n", bundle], signal, 15000));
}

function bundleResult(bundle: string, result: RunResult) {
  const output = result.stdout.trim();
  invariant(!result.truncated && !result.stderr.trim(), "DEVICE_OUTPUT_INVALID", "Cannot read the complete bundle dump", { bundle, code: result.code });
  if (output === "error: failed to get information and the parameters may be wrong.") return { output, data: undefined };
  invariant(result.code === 0, "DEVICE_OUTPUT_INVALID", "Bundle manager failed", { bundle, code: result.code });
  const data = parseBundleInfo(output);
  invariant(data.name === bundle, "DEVICE_OUTPUT_INVALID", "Bundle manager returned another package", { bundle });
  return { output, data };
}

export async function installedBundle(target: string, bundle: string, signal?: AbortSignal) {
  const { data } = await bundleDump(target, bundle, signal);
  invariant(data, "NOT_FOUND", `Application ${bundle} is not installed on ${target}`, { bundle, target });
  return data;
}

/** Identity of the installed copy (changes on every install/update); undefined when not installed. */
export async function installStamp(target: string, bundle: string, signal?: AbortSignal) {
  return stampOfBundle(bundle, (await bundleDump(target, bundle, signal)).data);
}

function stampOfBundle(bundle: string, data?: BundleInfo) {
  if (!data) return;
  invariant(Number.isSafeInteger(data.installTime) && Number.isSafeInteger(data.updateTime),
    "DEVICE_OUTPUT_INVALID", "Cannot verify package installation", { bundle });
  return `${data.installTime}:${data.updateTime}`;
}

/** Check the installation and its current patch together immediately before staging a new HQF. */
export async function patchBase(target: string, bundle: string, signal: AbortSignal, restarting = false) {
  requireBundle(bundle);
  // Include the crash inventory before a restarting patch. This also covers crashes
  // between applying the HQF and the subsequent launch, without an extra round trip.
  const result = await shell(target, [
    `bm dump -n ${bundle} && echo PATCH_STATUS && bm quickfix -q -b ${bundle} && echo PATCH_STATUS_DONE` +
    (restarting ? ` && { ${faultQuery}; } && echo FAULTS_DONE` : ""),
  ], signal, 15000);
  const frame = /^([\s\S]+?)\r?\nPATCH_STATUS\r?\n([\s\S]+?)\r?\nPATCH_STATUS_DONE(?:\r?\n([\s\S]+?)\r?\nFAULTS_DONE)?\s*$/.exec(result.stdout);
  invariant(frame && result.code === 0 && restarting === (frame[3] !== undefined),
    "DEVICE_OUTPUT_INVALID", "Incomplete application and patch status", { bundle, code: result.code });
  const { data } = bundleResult(bundle, { ...result, stdout: frame[1]! });
  const before = restarting ? parseFaultlogs(target, { ...result, stdout: frame[3]! }) : undefined;
  return { install: stampOfBundle(bundle, data), status: frame[2]!, ...(before && { before: { names: before.names, source: before.source } }) };
}

/** One device observation for patch selection. Each command must supply its own receipt. */
export async function installedProcess(target: string, bundle: string, signal: AbortSignal) {
  requireBundle(bundle);
  const result = await shell(target, [
    `p=$(pidof ${bundle}); echo "PID $? $p"; bm dump -n ${bundle}; echo "BUNDLE_DONE $?"`,
  ], signal, 15000);
  const frame = /^PID (\d+) ([^\r\n]*)\r?\n([\s\S]*?)\r?\nBUNDLE_DONE (\d+)\s*$/.exec(result.stdout);
  invariant(frame && result.code === 0 && !result.truncated && !result.stderr.trim(),
    "DEVICE_OUTPUT_INVALID", "Incomplete process and installation observation", { bundle, code: result.code });
  const pid = processId(bundle, { ...result, code: Number(frame[1]), stdout: frame[2]! });
  const { data } = bundleResult(bundle, { ...result, code: Number(frame[4]), stdout: frame[3]! });
  invariant(data || !pid, "DEVICE_OUTPUT_INVALID", "Running process has no matching installation", { bundle });
  return { pid, install: stampOfBundle(bundle, data) };
}

export async function pidOf(target: string, bundle: string, signal?: AbortSignal): Promise<number | undefined> {
  requireBundle(bundle);
  return processId(bundle, await shell(target, ["pidof", bundle], signal, 10000));
}

export function processId(bundle: string, { code, stdout, stderr, truncated }: Pick<RunResult, "code" | "stdout" | "stderr" | "truncated">) {
  const out = stdout.trim();
  // An unreadable process list must not turn a patch into a full installation.
  const valid = out ? code === 0 && /^[1-9]\d*(?:\s+[1-9]\d*)*$/.test(out) : code === 0 || code === 1;
  invariant(valid && !truncated && !stderr.trim(),
    "DEVICE_OUTPUT_INVALID", "Cannot determine whether the app is running", { bundle, code, output: clip(stderr || stdout, 300) });
  return out ? Number.parseInt(out, 10) : undefined;
}

/** Launch and watch for a few seconds: process alive and no new crash log means "started". */
export async function launchAndCheck(target: string, bundle: string, ability: string, module: string | undefined, signal: AbortSignal,
  observeMs = 3000, want?: Parameters<typeof wantArgs>[0], prior?: { names: string[]; source: string }) {
  const before = prior ?? await scanFaultlogs(target, signal);
  await launch(target, bundle, ability, module, signal, { restart: true, want });
  await delay(observeMs, undefined, { signal });
  // One post-launch sample, after the full observation interval. Keep the PID exit code separate.
  const sample = await shell(target, [
    `p=$(pidof ${bundle}); echo "PID $? $p"; ${faultQuery} && echo WINDOWS && { [ -z "$p" ] || hidumper -s WindowManagerService -a -a; } && echo SAMPLE_DONE`,
  ], signal, 15000);
  const frame = /^PID (\d+) ([^\r\n]*)\r?\n([\s\S]*?)^WINDOWS\r?\n([\s\S]*?)^SAMPLE_DONE\s*$/m.exec(sample.stdout);
  invariant(frame && !frame.index && frame[0].length === sample.stdout.length && sample.code === 0 && !sample.truncated && !sample.stderr,
    "EVIDENCE_MISSING", "Incomplete launch observation", { bundle, code: sample.code });
  const after = processId(bundle, { ...sample, code: Number(frame[1]), stdout: frame[2]! });
  const faults = parseFaultlogs(target, { ...sample, stdout: frame[3]! });
  invariant(before.source === faults.source, "EVIDENCE_MISSING", "Crash inventory source changed during launch");
  const previous = new Set(before.names);
  const crashes = faults.names.filter(name => !previous.has(name) && name.includes(`-${bundle}-`));
  const ok = !!after && crashes.length === 0;
  // A missing process without a new crash log is not evidence of a crash.
  const ui = ok ? await import("./ui.js") : undefined;
  const [blank, layout] = ui && after ? await Promise.all([
    import("./ui-media.js").then(m => m.blankScreen(target, signal)), ui.launchOverlap(target, after, bundle, frame[4]!, signal),
  ]) : [];
  signal.throwIfAborted();
  const overlap = blank?.blank ? undefined : layout;
  const smoke = crashes.length ? "FAIL_CRASH" : !after ? "FAIL_NO_PROCESS" : blank?.blank ? "FAIL_BLANK" :
    overlap?.status === "failed" ? "FAIL_UI_OVERLAP" : !blank || overlap?.status !== "passed" ? "INCONCLUSIVE" : "PASS";
  const paths = await import("./repeat.js");
  if (!want && !smoke.startsWith("FAIL_")) paths.noteLaunch(target, bundle);
  else paths.breakPath(target);
  return {
    started: ok, pid: after, crashed: crashes.length > 0, new_crash_logs: crashes, smoke,
    ...(blank ? { screen_uniformity: blank.uniform } : {}),
    ...(overlap && { overlap }),
    ...(smoke === "FAIL_CRASH" ? { next: { tool: "diagnose", action: "crash", target, bundle } } : {}),
    ...(smoke === "FAIL_NO_PROCESS" ? {
      next: { tool: "device", action: "log", target, grep: bundle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), from: "1m" },
      hint: "No app process was observed after launch, and no new crash log was found. Check the installed module/ability, any custom process name, and recent device logs (device action=log without bundle; bundle filtering requires a running PID)",
    } : {}),
    ...(smoke === "FAIL_BLANK" ? { hint: "The app runs but shows a blank screen: check the entry page (loadContent path), build() content and startup errors in device log" } : {}),
  };
}

/** All deployment paths preserve the same launch failure and evidence. */
export async function requireLaunch(result: Awaited<ReturnType<typeof launchAndCheck>>, target: string, bundle: string,
  project: string, signal: AbortSignal, details: Record<string, unknown> = {}) {
  if (result.started) return result;
  const crash = result.crashed ? await (await import("./diagnose.js")).crashSummary(target, bundle, result.new_crash_logs, project, signal) : undefined;
  const report = crash && !("diagnosis_error" in crash) ? crash : undefined;
  const location = report?.location, dependency = report?.failed_dependency;
  throw new ToolError("LAUNCH_FAILED", result.crashed ? "App crashed on startup" : "App process is not running after launch",
    { ...details, ...result, ...(crash ? { crash } : {}),
      ...(report?.faultlog && { next: { tool: "diagnose", action: "crash", target, bundle, project, name: report.faultlog } }) },
    dependency ? `Shared HSP ${dependency.stage} failed for ${dependency.bundle}/${dependency.module}. Check provider availability on this target and the application's module dependencies.`
      : location && "file" in location && location.file && location.line && ["mapped", "source"].includes(location.status)
      ? "Inspect " + location.file + ":" + location.line + " against the deployed build. After repair follow crash.regression."
      : location ? "The project line is unverified. Match the deployed app, source and source map before editing."
      : result.crashed ? "Run diagnose action=crash to see the crash report" : result.hint);
}

/* ----------------------------------- logs ----------------------------------- */

/** "30s" / "5m" / "2.5m" / "1h" / "120" (seconds) -> milliseconds. */
// Timestamps have no year. Keep historical queries in the unambiguous half of the calendar.
const logHistory = 180 * 86400000;
export function parseDuration(value: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(value.trim());
  invariant(m, "INVALID_INPUT", `Invalid duration ${value}`, undefined, "Use e.g. 30s, 5m, 1.5h or plain seconds");
  const n = Number(m[1]);
  const ms = Math.round(n * { ms: 1, s: 1000, m: 60000, h: 3600000 }[m[2] ?? "s"]!);
  invariant(Number.isSafeInteger(ms) && ms <= logHistory, "INVALID_INPUT", "HiLog dates have no year. Use a duration of at most 180 days");
  return ms;
}

/** HiLog supplies month and day without the year. */
const stampOf = (line: string) => /^(\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})/.exec(line)?.[1];
const hilogFailure = /^(?:error:|\[fail\])|permission denied|invalid option/i;

function logClock(reference: Date) {
  const year = reference.getUTCFullYear(), month = reference.getUTCMonth() + 1;
  return (stamp: string) => {
    const delta = Number(stamp.slice(0, 2)) - month;
    return Date.UTC(year + (delta > 6 ? -1 : delta < -6 ? 1 : 0), Number(stamp.slice(0, 2)) - 1, Number(stamp.slice(3, 5)),
      Number(stamp.slice(6, 8)), Number(stamp.slice(9, 11)), Number(stamp.slice(12, 14)), Number(stamp.slice(15, 18)));
  };
}
function formatStamp(ms: number) {
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}.${p(d.getUTCMilliseconds(), 3)}`;
}
// Cover only the requested minutes. Compact complete hours and days so the shell
// filter stays bounded even for a long window ending far behind a busy log tail.
function logPrefixes(lower: number, upper: number) {
  const prefixes: string[] = [];
  const end = Math.floor(upper / 60000) + 1;
  for (let t = Math.floor(lower / 60000); t < end;) {
    const span = t % 1440 === 0 && t + 1440 <= end ? 1440 : t % 60 === 0 && t + 60 <= end ? 60 : 1;
    prefixes.push(formatStamp(t * 60000).slice(0, span === 1440 ? 5 : span === 60 ? 8 : 11));
    t += span;
  }
  return prefixes;
}

/** Device wall clock as pseudo-UTC ms (same convention as faultlog names). */
function deviceNow(result: RunResult) {
  const s = result.stdout.trim();
  const n = (i: number, l: number) => Number(s.slice(i, i + l));
  invariant(result.code === 0 && !result.truncated && !result.stderr.trim() && /^\d{14}$/.test(s), "DEVICE_UNAVAILABLE", `Unexpected device clock: ${s.slice(0, 40)}`);
  const now = Date.UTC(n(0, 4), n(4, 2) - 1, n(6, 2), n(8, 2), n(10, 2), n(12, 2));
  invariant(new Date(now).toISOString().replace(/\D/g, "").startsWith(s), "DEVICE_OUTPUT_INVALID", "Invalid device date");
  return now;
}

// The clock and PID are read-only. Each needs its own exit code, even when HDC reports success.
async function logContext(target: string, bundle: string | undefined, timed: boolean, signal?: AbortSignal) {
  const date = "date +%Y%m%d%H%M%S";
  if (!timed) return { pid: bundle ? await pidOf(target, bundle, signal) : undefined };
  if (!bundle) return { now: deviceNow(await shell(target, [date], signal, 5000)) };
  requireBundle(bundle);
  const result = await shell(target, [
    `p=$(pidof ${bundle}); echo "PID $? $p"; t=$(${date}); echo "CLOCK $? $t"`,
  ], signal, 15000);
  const frame = /^PID (\d+) ([^\r\n]*)\r?\nCLOCK (\d+) ([^\r\n]*)(?:\r?\n)?$/.exec(result.stdout);
  invariant(frame && result.code === 0 && !result.truncated && !result.stderr.trim(),
    "DEVICE_OUTPUT_INVALID", "Incomplete process and clock observation", { bundle, code: result.code });
  return {
    pid: processId(bundle, { ...result, code: Number(frame[1]), stdout: frame[2]! }),
    now: deviceNow({ ...result, code: Number(frame[3]), stdout: frame[4]! }),
  };
}

interface LogOptions {
  lines?: number; bundle?: string; grep?: string; level?: string;
  /** relative window, e.g. from=5m to=1m => logs between 5 and 1 minutes ago (device clock) */
  from?: string; to?: string;
  /** follow: return lines newer than cursor (from a previous call), waiting up to wait_ms for new ones */
  follow?: boolean; cursor?: string; wait_ms?: number;
}

async function followLogLines(target: string, filters: string[], cursor: string, clock: ReturnType<typeof logClock>, waitMs: number, limit: number, signal?: AbortSignal) {
  const [since, consumed] = cursor.split("#") as [string, string?];
  const sinceTime = clock(since);
  const controller = new AbortController();
  const streamSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const stop = () => controller.abort();
  const deadline = setTimeout(stop, waitMs);
  const marker = "__DEVECO_HILOG_READY__";
  let ready = false, batch: NodeJS.Timeout | undefined, ordinal = 0, bytes = 0, scanned = 0, capped = false, issue: string | undefined;
  const rows: string[] = [];
  try {
    const result = await run(toolCommand("hdc", ["-t", target, "shell", `printf '%s\\n' ${marker}; exec hilog ${filters.join(" ")}`]), {
      signal: streamSignal, keepBytes: 8192, allowFailure: true,
      onLine(line) {
        if (line === marker) { ready = true; return; }
        const stamp = stampOf(line);
        if (!stamp) {
          if (TARGET_GONE.test(line) || hilogFailure.test(line)) { issue = line; stop(); }
          return;
        }
        if (line.includes("C02C02/PARAM")) return;
        scanned++;
        const time = clock(stamp);
        if (time < sinceTime) return;
        const size = Buffer.byteLength(line) + 1;
        if (rows.length >= limit || bytes + size > 4 * 1024 * 1024) { capped = true; stop(); return; }
        rows.push(line);
        bytes += size;
        if (stamp === since) ordinal++;
        // Let the current output batch drain so a burst can fill a page.
        if (!batch && (time > sinceTime || consumed !== undefined && ordinal > Number(consumed))) batch = setTimeout(stop, 50);
      },
    });
    if (TARGET_GONE.test(result.stdout + result.stderr)) throw gone(target);
    throw new ToolError("DEVICE_OUTPUT_INVALID", "The live HiLog stream ended before its deadline", { code: result.code, output: (result.stderr || result.stdout).slice(-500) });
  } catch (error) {
    signal?.throwIfAborted();
    if (issue && TARGET_GONE.test(issue)) throw gone(target);
    if (issue) throw new ToolError("DEVICE_OUTPUT_INVALID", "HiLog could not start or continue streaming", { output: issue.slice(0, 500) });
    if (!controller.signal.aborted || !(error instanceof ToolError && error.code === "CANCELLED")) throw error;
    if (!ready) throw new ToolError("TIMEOUT", "The device did not open the HiLog stream within the wait period");
  } finally {
    clearTimeout(deadline);
    clearTimeout(batch);
  }
  return { raw: rows.join("\n"), truncated: capped || scanned > limit };
}

export async function hilog(target: string, options: LogOptions, signal?: AbortSignal) {
  // `-x` (dump buffer) cannot be combined with -z; take the tail via the device shell instead.
  const from = options.from === undefined ? undefined : parseDuration(options.from);
  const to = options.to === undefined ? undefined : parseDuration(options.to);
  invariant(from === undefined || to === undefined || from >= to, "INVALID_INPUT", "from must be further in the past than to (e.g. from=5m to=1m)");
  invariant(options.follow ? from === undefined && to === undefined : options.cursor === undefined && options.wait_ms === undefined,
    "INVALID_INPUT", "Use from/to for a snapshot or follow=true with an optional cursor and wait_ms");
  const lines = Math.min(options.lines ?? 300, 20000);
  const match = options.grep ? grepMatcher(options.grep) : undefined;
  const filters: string[] = [];
  const levels = ["D", "I", "W", "E", "F"];
  if (options.level) filters.push("-L", levels.slice(levels.indexOf(options.level)).join(","));
  const timed = from !== undefined || to !== undefined || !!options.follow && !options.cursor;
  const { pid, now } = await logContext(target, options.bundle, timed, signal);
  if (options.bundle) {
    invariant(pid, "NOT_FOUND", `${options.bundle} is not running`, undefined, "Launch the app, or omit bundle to read all logs");
    filters.push("-P", String(pid));
  }
  // Drop hilog's own permission noise (the query process logs its own PARAM reads).
  const scanLimit = options.grep || options.from || options.to || options.follow ? 50000 : lines;
  let transportTruncated = false;
  const read = async (prefixes?: string[]) => {
    const marker = "__DEVECO_HILOG_EXIT__";
    // Keep diagnostics and the exit marker even when they have no timestamp.
    const wanted = prefixes ? ` | grep -E '^([^0-9]|${prefixes.join("|")})'` : "";
    // Carry HiLog's own exit status through grep and tail. The shell otherwise reports only tail's exit.
    const command = `{ hilog -x ${filters.join(" ")} 2>&1; result=$?; printf '\\n${marker}%s\\n' "$result"; }${wanted} | grep -v -e 'C02C02/PARAM' -e '^$' | tail -n ${scanLimit + 2}`;
    const result = await shell(target, [command], signal, prefixes ? 60000 : 30000);
    transportTruncated ||= result.truncated === true;
    const exit = /(?:^|\r?\n)__DEVECO_HILOG_EXIT__(\d+)\s*$/.exec(result.stdout);
    const raw = exit ? result.stdout.slice(0, exit.index) : result.stdout;
    const issue = raw.split(/\r?\n/).find((line) => !stampOf(line) && hilogFailure.test(line)) ?? result.stderr.trim();
    invariant(result.code === 0 && exit && exit[1] === "0" && !issue, "DEVICE_OUTPUT_INVALID", "HiLog snapshot did not complete successfully",
      { code: result.code, hilog_exit: exit ? Number(exit[1]) : null, output: clip(issue || raw, 500) });
    return raw;
  };

  const lower = from === undefined ? undefined : now! - from;
  const upper = to === undefined ? undefined : now! - to;
  const boundClock = now === undefined ? undefined : logClock(new Date(now));
  if (options.follow) {
    // A live reader processes each line once within this call. Zero wait explicitly takes one snapshot.
    const since = options.cursor ?? formatStamp(now! - 1000);
    invariant(/^\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}(?:#\d+)?$/.test(since), "INVALID_INPUT", "cursor must come from a previous follow response");
    // With an existing cursor the month anchors the recent ring buffer, without another device query.
    const anchor = boundClock ?? logClock(new Date(Date.UTC(2000, Number(since.slice(0, 2)) - 1, 1)));
    invariant(formatStamp(anchor(since)) === since.split("#")[0], "INVALID_INPUT", "cursor contains an invalid date");
    const waitMs = Math.min(options.wait_ms ?? 5000, 30000);
    let raw: string;
    if (waitMs > 0) {
      const stream = await followLogLines(target, filters, since, anchor, waitMs, scanLimit, signal);
      raw = stream.raw;
      transportTruncated ||= stream.truncated;
    } else raw = await read();
    const selection = selectLogLines(raw, { limit: lines, match, cursor: since, clock: anchor });
    return { ...(await summarizeLog(selection.text)), cursor: selection.cursor ?? since,
      scan: { limit: scanLimit, possibly_truncated: transportTruncated || raw.split(/\r?\n/).filter(Boolean).length > scanLimit, has_more: selection.has_more },
      next: "Call again with follow=true and this cursor; the cursor tracks consumed lines, including non-matches" };
  }
  const raw = await read(now === undefined ? undefined : logPrefixes(lower ?? now - logHistory, upper ?? now));
  const selection = selectLogLines(raw, { limit: lines, match, lower, upper, clock: boundClock });
  return { ...(await summarizeLog(selection.text)),
    scan: { limit: scanLimit, possibly_truncated: transportTruncated || raw.split(/\r?\n/).filter(Boolean).length > scanLimit, has_more: selection.has_more },
    ...(lower !== undefined || upper !== undefined ? { window: { from: lower === undefined ? null : formatStamp(lower), to: upper === undefined ? null : formatStamp(upper) } } : {}) };
}

/** Filter before limiting. Follow pages consume matching lines chronologically, including timestamp ties. */
export function selectLogLines(raw: string, options: { limit: number; match?: ReturnType<typeof grepMatcher>; lower?: number; upper?: number; cursor?: string; clock?: ReturnType<typeof logClock> }) {
  const [since, consumed] = (options.cursor ?? "").split("#"), counts = new Map<string, number>();
  const anchor = since ? Date.UTC(2000, Number(since.slice(0, 2)) - 1, 1) : options.upper ?? options.lower;
  const clock = options.clock ?? (anchor === undefined ? undefined : logClock(new Date(anchor)));
  const sinceTime = since ? clock!(since) : -Infinity;
  const records = raw.split(/\r?\n/).filter(Boolean).map((line) => {
    const stamp = stampOf(line), n = (counts.get(stamp ?? "") ?? 0) + 1;
    if (stamp) counts.set(stamp, n);
    return { line, time: stamp ? clock?.(stamp) : undefined, n, cursor: stamp ? `${stamp}#${n}` : undefined };
  }).filter((r) => !options.cursor || r.time !== undefined && (r.time > sinceTime || r.time === sinceTime && consumed !== undefined && r.n > Number(consumed)));
  const window = records.filter((r) => (options.lower === undefined || r.time !== undefined && r.time >= options.lower) && (options.upper === undefined || r.time !== undefined && r.time <= options.upper));
  const hits = options.match?.(window.map((r) => r.line));
  const matched = hits ? window.filter((_, i) => hits[i]) : window;
  const picked = options.cursor ? matched.slice(0, options.limit) : matched.slice(-options.limit);
  const hasMore = matched.length > picked.length;
  return { text: picked.map((r) => r.line).join("\n"), has_more: hasMore, scanned_new: records.length,
    cursor: (hasMore ? picked.at(-1) : records.at(-1))?.cursor ?? options.cursor };
}

async function summarizeLog(stdout: string) {
  const lines = stdout.split(/\r?\n/).filter(Boolean);
  const text = lines.join("\n");
  const artifact = text.length > 8000 ? await saveArtifact(text) : undefined;
  if (!artifact) return { lines: lines.length, errors: lines.filter((l) => /\s[EF]\s/.test(l)).slice(-20), tail: text };
  // Long logs: the full text is in the artifact; inline stays under ~7 KB whatever the line lengths
  // (errors up to 3 KB, the tail fills the rest; single lines clipped to 300 chars).
  const clip = (l: string) => (l.length > 300 ? `${l.slice(0, 300)}…` : l);
  const fit = (items: string[], budget: number) => {
    const out: string[] = [];
    for (let i = items.length - 1, used = 0; i >= 0; i--) { const l = clip(items[i]!); if (used + l.length + 1 > budget) break; out.unshift(l); used += l.length + 1; }
    return out;
  };
  const errors = fit(lines.filter((l) => /\s[EF]\s/.test(l)).slice(-20), 3000);
  const tail = fit(lines.slice(-40), 7000 - errors.join("\n").length);
  return { lines: lines.length, errors, tail: tail.join("\n"), artifact_id: artifact.artifact_id, ...(tail.length < Math.min(40, lines.length) ? { tail_lines: tail.length } : {}) };
}

export async function clearLog(target: string, signal?: AbortSignal) {
  const { checkedCommand } = await import("./device-controls.js");
  await checkedCommand(target, ["hilog", "-r"], signal);
  return { cleared: true };
}

const faultDir = "/data/log/faultlog/faultlogger";
/** Choose one readable source before scanning. A failed scan cannot prove an empty inventory. */
const faultQuery = 'if [ -r ' + faultDir + ' ]; then echo DIRECTORY; ls ' + faultDir +
  '; else hidumper -s 1201 -a "-p Faultlogger"; fi';

async function scanFaultlogs(target: string, signal?: AbortSignal) {
  return parseFaultlogs(target, await shell(target, [faultQuery], signal, 15000));
}

function parseFaultlogs(target: string, result: RunResult) {
  const directory = result.stdout.startsWith("DIRECTORY");
  const readable = directory ? !/denied|no such file|not found|^ls:/im.test(result.stdout) : /Fault log list:/.test(result.stdout);
  invariant(result.code === 0 && !result.truncated && !result.stderr.trim() && readable,
    "EVIDENCE_MISSING", "Cannot read crash inventory", { target, code: result.code });
  const names = [...new Set([...result.stdout.matchAll(/(?:jscrash|cppcrash|appfreeze|sysfreeze)-[A-Za-z0-9_.-]+/g)].map(m => m[0]))];
  return { names, source: directory ? "directory" : "Faultlogger", result };
}

export async function faultlogInventory(target: string, signal?: AbortSignal) {
  const { names, source, result } = await scanFaultlogs(target, signal);
  invariant(!/(?:permission denied|access denied|not supported|^\s*\[?fail(?:ed)?\]?[: ]|^\s*error:)/im.test(result.stdout),
    "EVIDENCE_MISSING", "Crash inventory reported a failure", { target, source });
  return { names, source };
}

export async function faultlogNames(target: string, signal?: AbortSignal) {
  return (await scanFaultlogs(target, signal)).names;
}

export async function readFaultlog(target: string, name: string, signal?: AbortSignal): Promise<string> {
  invariant(/^[A-Za-z0-9_.-]+$/.test(name) && name !== "." && name !== "..", "INVALID_INPUT", "Invalid fault log name");
  const file = faultDir + "/" + name;
  const command = 'if [ -r ' + file + ' ]; then cat ' + file +
    '; else hidumper -s 1201 -a "-p Faultlogger -f ' + name.replace(/\.log$/, "") + '"; fi';
  const result = await shell(target, [command], signal, 20000);
  const report = result.stdout.replace(/^[\s\S]*?-{10,}HiviewService-{10,}/, "").trim();
  invariant(result.code === 0 && !result.truncated && !result.stderr.trim() && /Generated by|Timestamp:|Module name:/.test(report),
    "EVIDENCE_MISSING", "Cannot read a complete fault report", { name, code: result.code });
  return report;
}

/* ----------------------------------- files ----------------------------------- */

export async function sendFile(target: string, local: string, remote: string, signal?: AbortSignal) {
  invariant(fs.existsSync(local), "NOT_FOUND", `${local} does not exist`);
  const result = await hdc(["-t", target, "file", "send", local, remote], signal, 300000, true);
  invariant(fileTransferCompleted(result), "PROCESS_FAILED", `Send failed: ${clip(result.stdout + result.stderr, 300)}`);
  return { sent: local, remote };
}
export async function recvFile(target: string, remote: string, local: string, signal?: AbortSignal) {
  fs.mkdirSync(path.dirname(local), { recursive: true });
  const work = fs.mkdtempSync(path.join(path.dirname(local), ".deveco-recv-"));
  const received = path.join(work, "received");
  try {
    const result = await hdc(["-t", target, "file", "recv", remote, received], signal, 300000, true);
    const stat = fs.lstatSync(received, { throwIfNoEntry: false });
    invariant(fileTransferCompleted(result) && stat?.isFile(), "PROCESS_FAILED", `Receive failed: ${clip(result.stdout + result.stderr, 300)}`);
    signal?.throwIfAborted();
    fs.renameSync(received, local);
    return { received: remote, local, bytes: stat!.size };
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

/* ---------------------------------- sqlite ---------------------------------- */

const readonlySql = /^\s*(select|pragma|with|explain|\.tables|\.schema|\.indexes|\.dbinfo)\b/i;
export function readonlySqlAllowed(sql: string) {
  return sql.split(/;\s*(?=\S)/).map((s) => s.trim()).filter(Boolean).every((s) => readonlySql.test(s));
}

/** Query an on-device SQLite database (app rdb stores, preferences, ...). Read-only unless write=true. */
/** App RDB stores of debuggable apps: /data/app/el2/<user>/database/<bundle>/<module>/rdb/<name>. */
export function appDatabasePath(bundle: string, name: string, module?: string) {
  invariant(module, "INVALID_INPUT", "A relative db name needs the owning module; no default is assumed", undefined, "Pass module from module.json5 (e.g. entry or default), or use an absolute db path");
  invariant(/^[\w.]+$/.test(bundle) && /^[\w.-]+$/.test(name) && name !== "." && name !== ".." && /^[\w-]+$/.test(module), "INVALID_INPUT", "Invalid bundle, module or database name");
  return `/data/app/el2/100/database/${bundle}/${module}/rdb/${name}`;
}

export async function sqlite(target: string, db: string, sql: string, options: { write?: boolean; limit?: number } = {}, signal?: AbortSignal) {
  invariant((db === ":memory:" || db.startsWith("/")) && !/['"`$;|&<>\n]/.test(db), "INVALID_INPUT", "db must be an absolute device path (or :memory:) without shell characters");
  invariant(sql.trim(), "INVALID_INPUT", "sql is required");
  if (!options.write)
    invariant(readonlySqlAllowed(sql), "INVALID_INPUT", "Only SELECT/PRAGMA/WITH/EXPLAIN and .tables/.schema are allowed", undefined, "Pass write=true to modify the database (be careful: the app may hold it open)");
  // Pass SQL through stdin-free argv; single-quote escape for the device shell.
  const quoted = `'${sql.replace(/'/g, `'\\''`)}'`;
  const dot = /^\s*\./.test(sql);
  const result = await shell(target, [`sqlite3 ${dot ? "" : "-json "}${options.write ? "" : "-readonly "}'${db}' ${quoted}`], signal, 30000);
  const text = (result.stdout + result.stderr).trim();
  if (/^(?:Error|Parse error|Runtime error).*file is not a database/i.test(text))
    throw new ToolError("SQLITE_FAILED", "SQLite cannot read this file as a database", { db, reason: "encrypted_or_invalid" },
      "Verify the store path and format. For encrypted stores use an app-owned test or export. This error alone does not establish encryption.");
  invariant(result.code === 0 && !result.truncated && !result.stderr.trim() && !/^(Error|Parse error|Runtime error)/m.test(text),
    "SQLITE_FAILED", text.slice(0, 500) || "SQLite command did not complete", { db, exit_code: result.code, truncated: result.truncated }, /unable to open/i.test(text) ? "Verify the exact bundle, owning module and db name, and that the debuggable app has created the database. App databases live under /data/app/el2/100/database/<bundle>/<module>/rdb/<name>" : undefined);
  if (dot || !text) return { output: text.slice(0, 20000) };
  let rows: unknown;
  try { rows = JSON.parse(text); }
  catch { throw new ToolError("SQLITE_FAILED", "SQLite did not return valid JSON", { db }); }
  invariant(Array.isArray(rows) && rows.every(row => row && typeof row === "object" && !Array.isArray(row)),
    "SQLITE_FAILED", "SQLite did not return a list of rows", { db });
  const limit = options.limit ?? 200;
  const artifact = rows.length > limit ? await saveArtifact(JSON.stringify(rows), "application/json") : undefined;
  return { rows: rows.slice(0, limit), total: rows.length, ...(artifact ? { artifact_id: artifact.artifact_id } : {}) };
}

/** Query-only executables can accept arguments; mixed read/write commands need explicit query forms. */
const readonlyCommands = new Set(["ls", "cat", "ps", "top", "df", "du", "pidof", "uname", "free", "uptime", "id", "whoami", "netstat"]);
const queryCommands = ["param", "hidumper", "bm", "aa", "date", "getprop", "wm", "hilog", "mount", "ifconfig", "power-shell"];
export function readonlyShellArgs(command: string): string[] {
  invariant(!/[;&|`$<>\r\n\0'"\\]/.test(command), "INVALID_INPUT", "Shell operators, quotes and escapes are not allowed in read-only shell");
  const parts = command.trim().split(/\s+/);
  const [head = "", ...args] = parts;
  let allowed = readonlyCommands.has(head);
  switch (head) {
    case "mount": allowed = args.length === 0; break;
    case "ifconfig": allowed = args.length === 0 || (args.length === 1 && /^(?:-a|[A-Za-z][A-Za-z0-9_.:-]*)$/.test(args[0]!)); break;
    case "date": allowed = /^(?:-u(?: \+[^ ]+)?|\+[^ ]+|--help)?$/.test(args.join(" ")); break;
    case "getprop": allowed = args.length <= 1 && (!args.length || /^[\w.]+$/.test(args[0]!)); break;
    case "param": allowed = args[0] === "get" && args.length <= 2 && (args.length === 1 || /^[\w.]+$/.test(args[1]!)); break;
    case "aa": allowed = args[0] === "dump"; break;
    case "bm": allowed = args[0] === "dump" || (args.length === 4 && args[0] === "quickfix" && args[1] === "-q" && args[2] === "-b" && /^[A-Za-z][A-Za-z0-9_.]*$/.test(args[3]!)); break;
    case "hidumper": allowed = args.length === 0 || (args.length === 1 && ["-h", "-l"].includes(args[0]!)) || (args.length === 2 && args[0] === "-s" && /^[\w.]+$/.test(args[1]!)); break;
    case "wm": allowed = args.length === 1 && ["help", "size", "density"].includes(args[0]!); break;
    case "hilog": allowed = args.length === 1 && ["-h", "--help", "-x"].includes(args[0]!); break;
    case "power-shell": allowed = args.length === 1 && args[0] === "dump"; break;
  }
  invariant(allowed, "INVALID_INPUT", `Unsupported read-only command form: ${head}`, { commands: [...readonlyCommands, ...queryCommands] },
    "Use query-only arguments; use device action=log for filtered logs or explicit clear, and ui screenshot for screen capture");
  return parts;
}
export async function readonlyShell(target: string, command: string, signal?: AbortSignal) {
  const parts = readonlyShellArgs(command);
  const result = await shell(target, parts, signal, 30000);
  const text = result.stdout + (result.stderr ? `\n${result.stderr}` : "");
  const artifact = text.length > 12000 ? await saveArtifact(text) : undefined;
  return { exit_code: result.code, output: clip(text, 12000), ...(artifact ? { artifact_id: artifact.artifact_id } : {}) };
}
