import { buildInfo, config, stateDir, version } from "../core/config.js";
import { errorResult, invariant } from "../core/errors.js";
import { sdkInfo, toolchain, type Component } from "../core/toolchain.js";

/** Loaded build, independent of workspace configuration, SDK and device access. */
export function serverIdentity() {
  return { version, build_id: buildInfo.input_hash, node: process.version };
}

/** One call that tells the host what works, what is missing and how to fix it. */
export async function doctor(options: { project?: string; target?: string; remote?: boolean }, signal: AbortSignal) {
  const checks: { name: string; ok: boolean; detail?: unknown; fix?: string }[] = [];
  try {
    await (await import("../core/db.js")).database();
    checks.push({ name: "state", ok: true, detail: { dir: stateDir() } });
  } catch (error) {
    const detail = errorResult(error);
    checks.push({ name: "state", ok: false, detail, fix: detail.hint ?? `Check permissions of ${stateDir()} (or set DEVECO_STATE_DIR)` });
  }
  let tc: ReturnType<typeof toolchain> | undefined;
  try {
    tc = toolchain();
    checks.push({ name: "toolchain", ok: true, detail: { kind: tc.kind, version: tc.version, root: tc.root } });
  } catch (error) {
    checks.push({ name: "toolchain", ok: false, detail: errorResult(error), fix: 'Install DevEco Studio or Command Line Tools and set "studio"/"clt" in DEVECO_CONFIG' });
  }
  if (tc) {
    const sdk = sdkInfo(tc);
    checks.push({ name: "sdk", ok: !!sdk?.api_level, detail: sdk ?? undefined, fix: sdk?.api_level ? undefined : "Install an SDK via DevEco Studio SDK Manager" });
    const important: [Component, string][] = [
      ["node", "run hvigor/ohpm"], ["hvigor", "build"], ["ohpm", "install dependencies"], ["hdc", "devices"], ["arkts", "ArkTS language service"],
      ["etsLoader", "ArkTS static check"], ["java", "signing / HQF"], ["signer", "signing"], ["linter", "Code Linter"], ["clangd", "C/C++ language service"],
      ["emulator", "emulator"], ["apiscan", "API compatibility scan"],
    ];
    const missing = important.filter(([c]) => !tc!.components[c]).map(([c, use]) => `${c} (${use})`);
    checks.push({ name: "components", ok: missing.length === 0, detail: missing.length ? { missing } : { all: important.length } });
  }
  let targets: string[] = [];
  let deviceApi: number | undefined;
  if (tc?.components.hdc) {
    try {
      const { listTargets, deviceInfo } = await import("./device.js");
      targets = await listTargets(signal);
      const target = options.target ?? (targets.length === 1 ? targets[0] : undefined);
      invariant(!target || targets.includes(target), "DEVICE_UNAVAILABLE", "Requested device is not connected", { target });
      const info = target ? await deviceInfo(target, signal) : undefined;
      deviceApi = info?.api_level;
      checks.push({
        name: "devices", ok: targets.length > 0, detail: { connected: targets, info },
        fix: targets.length ? undefined : "Connect a device with USB debugging, or start an emulator (emulator action=start)",
      });
    } catch (error) {
      signal.throwIfAborted();
      checks.push({ name: "devices", ok: false, detail: { connected: targets, ...errorResult(error) } });
    }
  } else if (options.target) {
    checks.push({ name: "devices", ok: false, detail: { target: options.target }, fix: "Install SDK toolchains including HDC" });
  }
  if (options.project) {
    try {
      const { inspectProject, projectInfo } = await import("./project.js");
      const info = projectInfo(inspectProject(options.project));
      checks.push({ name: "project", ok: true, detail: info, fix: info.dependencies_installed ? undefined : "Run project action=sync" });
      if (tc) checks.push(compatibility(info.sdk, sdkInfo(tc)?.api_level ?? undefined, deviceApi));
    } catch (error) {
      checks.push({ name: "project", ok: false, detail: errorResult(error) });
    }
  }
  const { status: kbStatus } = await import("./knowledge.js");
  try {
    const kb = await kbStatus(options.remote ?? false, signal);
    checks.push({ name: "knowledge", ok: !!kb.installed, detail: kb,
      fix: !kb.installed || ("update_available" in kb && kb.update_available) ? "knowledge action=update" : undefined });
  } catch (error) {
    signal.throwIfAborted();
    checks.push({ name: "knowledge", ok: false, detail: errorResult(error) });
  }
  const { status: authStatus } = await import("./auth.js");
  const auth = await Promise.all((["developer", "codegenie"] as const).map(provider =>
    authStatus(provider).catch(error => ({ provider, error: errorResult(error) }))));
  const ok = auth.every(a => "logged_in" in a);
  checks.push({ name: "auth", ok, detail: auth, fix: !ok ? "Inspect auth errors before logging in" :
    auth.some(a => !a.logged_in) ? "Optional: auth action=login provider=codegenie (cloud knowledge) / developer (signing)" : undefined });
  const required = ["state", "toolchain", "sdk"];
  if (options.target) required.push("devices");
  if (options.project) required.push("project", "compatibility");
  if (options.remote) required.push("knowledge");
  return {
    server: { ...serverIdentity(), state_dir: stateDir(), config: process.env.DEVECO_CONFIG ?? null, retention_days: config().retention_days },
    ok: required.every(name => checks.some(check => check.name === name && check.ok)),
    checks,
    capabilities: await (await import("./capabilities.js")).capabilities(options.project, targets, options.target, deviceApi),
  };
}

/** API level from "5.0.0(12)", "6.0.2(22)", "26.0.0" or "12". */
export function apiOf(version?: string): number | undefined {
  if (!version) return undefined;
  const paren = /\((\d+)\)/.exec(version)?.[1];
  if (paren) return Number(paren);
  const major = Number(/^(\d+)/.exec(version)?.[1]);
  // Platform 26.0.0 maps to API 26; bare integers are API levels.
  return Number.isFinite(major) ? major : undefined;
}

/** Project SDK vs installed SDK vs device API (upstream `check versions`, extended with fixes). */
export function compatibility(sdk: { compile?: string; target?: string; compatible?: string }, installedApi: number | undefined, deviceApi: number | undefined) {
  const compile = apiOf(sdk.compile), compatible = apiOf(sdk.compatible);
  const problems: string[] = [];
  const fixes: string[] = [];
  if (compile && installedApi && compile > installedApi) {
    problems.push(`compileSdkVersion API ${compile} is newer than the installed SDK (API ${installedApi})`);
    fixes.push("Install the matching SDK in DevEco Studio, or lower compileSdkVersion in build-profile.json5");
  }
  if (compatible && compile && compatible > compile) {
    problems.push(`compatibleSdkVersion API ${compatible} exceeds compileSdkVersion API ${compile}`);
    fixes.push("Set compatibleSdkVersion <= compileSdkVersion");
  }
  if (compatible && deviceApi && deviceApi < compatible) {
    problems.push(`Device API ${deviceApi} is below compatibleSdkVersion API ${compatible}: install will fail`);
    fixes.push("Use a newer device/emulator image, or lower compatibleSdkVersion (check APIs with code action=api_scan)");
  }
  return { name: "compatibility", ok: problems.length === 0, detail: { compile_api: compile, compatible_api: compatible, installed_sdk_api: installedApi, device_api: deviceApi, problems }, fix: fixes.join("; ") || undefined };
}
