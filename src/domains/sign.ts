import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { crc32 } from "node:zlib";
import { invariant, ToolError } from "../core/errors.js";
import { atomicWrite, clip, fileSha256, isFile, JsonObjectBoundary, readJson5 } from "../core/files.js";
import { run } from "../core/proc.js";
import { toolchain, toolCommand } from "../core/toolchain.js";
import { credentials, serviceBase, teams } from "./auth.js";
import { shell } from "./device.js";
import { inspectProject, moduleManifest, type Module } from "./project.js";

/** AppGallery Connect API; DEVECO_AGC_URL points tests at a local mock (never set in normal use). */

/* ------------------------ Studio/Hvigor password material ------------------------ */
// Layout and algorithm match DevEco Studio / deveco-cli KeyManager (MIT):
// <dir>/material/{fd/0..2, ac, ce} ; AES-128-GCM frame [len(4)][iv(12)][ct+tag]
const FIXED = Buffer.from([0x31, 0xf3, 0x09, 0x73, 0xd6, 0xaf, 0x5b, 0xb8, 0xd3, 0xbe, 0xb1, 0x58, 0x65, 0x83, 0xc0, 0x77]);

function gcmEncrypt(key: Buffer, plain: Buffer) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-128-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, iv, body]);
}
function gcmDecrypt(key: Buffer, data: Buffer) {
  const length = data.readUInt32BE(0);
  const body = data.subarray(16, 16 + length);
  const decipher = crypto.createDecipheriv("aes-128-gcm", key, data.subarray(4, 16));
  decipher.setAuthTag(body.subarray(-16));
  return Buffer.concat([decipher.update(body.subarray(0, -16)), decipher.final()]);
}
function readUnique(dir: string): Buffer {
  const files = fs.readdirSync(dir).filter((f) => f !== ".DS_Store");
  invariant(files.length === 1, "SIGN_MATERIAL_INVALID", `Expected one file in ${dir}`);
  const file = path.join(dir, files[0]!);
  return fs.statSync(file).isDirectory() ? readUnique(file) : fs.readFileSync(file);
}
function rootKey(parts: Buffer[], salt: Buffer) {
  const merged = Buffer.from(FIXED);
  for (const part of parts) for (let i = 0; i < 16; i++) merged[i] = merged[i]! ^ part[i]!;
  return crypto.pbkdf2Sync(Buffer.from(merged.toString("utf8"), "utf8"), salt, 10000, 16, "sha256");
}
function workKey(baseDir: string): Buffer {
  const material = path.join(baseDir, "material");
  if (fs.existsSync(material)) {
    const parts = [0, 1, 2].map((i) => readUnique(path.join(material, "fd", String(i))));
    return gcmDecrypt(rootKey(parts, readUnique(path.join(material, "ac"))), readUnique(path.join(material, "ce")));
  }
  const parts = [0, 1, 2].map(() => crypto.randomBytes(16));
  const salt = crypto.randomBytes(16);
  const work = crypto.randomBytes(16);
  const put = (dir: string, data: Buffer) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, crypto.randomBytes(8).toString("hex")), data, { mode: 0o600 });
  };
  parts.forEach((p, i) => put(path.join(material, "fd", String(i)), p));
  put(path.join(material, "ac"), salt);
  put(path.join(material, "ce"), gcmEncrypt(rootKey(parts, salt), work));
  return work;
}
export const encryptPassword = (password: string, storeFile: string) => gcmEncrypt(workKey(path.dirname(storeFile)), Buffer.from(password)).toString("hex");
export function decryptPassword(hex: string, storeFile: string) {
  invariant(fs.existsSync(path.join(path.dirname(storeFile), "material")), "SIGN_MATERIAL_INVALID",
    "Signing password encryption material is missing beside the keystore", { keystore: storeFile },
    "Use the original DevEco signing material directory, or pass explicit signing fields with plaintext passwords");
  try { return gcmDecrypt(workKey(path.dirname(storeFile)), Buffer.from(hex, "hex")).toString("utf8"); }
  catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError("SIGN_MATERIAL_INVALID", "Cannot decrypt signing password with the keystore's DevEco material", { keystore: storeFile },
      "Use the original matching material directory, or pass explicit signing fields with plaintext passwords");
  }
}

/* ------------------------------ cloud requests ------------------------------ */

const CERTIFICATE_LIST = "/api/cps/harmony-cert-manage/v1/cert/list";

export async function request(team: string, route: string, method: "POST" | "GET" | "DELETE", body?: unknown, signal?: AbortSignal) {
  const auth = await credentials("developer", signal);
  const cloud = await serviceBase(auth.region, "agcsign", signal);
  const response = await fetch(cloud + route, {
    method, redirect: "error",
    headers: { uid: auth.userId, teamId: team, oauth2Token: auth.access, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.any([AbortSignal.timeout(30000), ...(signal ? [signal] : [])]),
  });
  if (response.status === 401) {
    await response.body?.cancel();
    throw new ToolError("AUTH_REQUIRED", "AppGallery Connect rejected the developer login", { method, status: 401 },
      "Sign in again. Check the current cloud state before issuing another write.");
  }
  const text = await response.text();
  invariant(response.ok, "HTTP_ERROR", `AppGallery Connect returned HTTP ${response.status} ${response.statusText}`,
    { body: text.slice(0, 500) }, response.status === 403 ? "The account lacks AGC permission for this team, or a proxy blocks connect-api.cloud.huawei.com" : undefined);
  const data = text ? (JSON.parse(text) as Record<string, any>) : {};
  invariant(data && typeof data === "object" && !Array.isArray(data) &&
    (!Object.hasOwn(data, "ret") || Number.isSafeInteger(data.ret?.code)), "EVIDENCE_MISSING", "Invalid AGC response");
  if (data.ret && data.ret.code !== 0) {
    const hint = /205389938/.test(text) ? "Profile limit reached: delete old debug profiles in AGC"
      : /205389859/.test(text) ? "Device limit reached: remove unused devices in AGC"
      : /205389872/.test(text) ? "Certificate limit reached for this team. Keep existing signing material and build with it; request additional quota in AGC. Auto replacement also needs a free slot and never revokes a working certificate to make room."
      : /205389904/.test(text) ? "This account is not enabled for HarmonyOS app development in this team: apply for the permission in AppGallery Connect, or use another team (auth action=teams)"
      : /agreement/i.test(text) ? "Sign the HUAWEI Developer Basic Service Agreement in AppGallery Connect or DevEco Studio first"
      : /205389830/.test(text) ? "A profile with this name already exists: use another name" : undefined;
    throw new ToolError("SIGN_CLOUD_REJECTED", `AGC rejected ${route} (${data.ret.code}): ${data.ret.msg ?? ""}`, undefined, hint);
  }
  return data;
}

export async function download(team: string, source: string, file: string, signal?: AbortSignal) {
  const reply = await request(team, "/api/amis/app-manage/v1/objects/url/reapply", "POST", { sourceUrls: source }, signal);
  const first = reply.urlsInfo?.[0] as { newUrl: string; sha256: string } | undefined;
  invariant(first, "SIGN_CLOUD_REJECTED", "AGC returned no download URL");
  const response = await fetch(first.newUrl, { signal: AbortSignal.any([AbortSignal.timeout(60000), ...(signal ? [signal] : [])]) });
  invariant(response.ok, "HTTP_ERROR", `Download failed (HTTP ${response.status})`);
  const bytes = Buffer.from(await response.arrayBuffer());
  invariant(crypto.createHash("sha256").update(bytes).digest("hex") === first.sha256.toLowerCase(), "INTEGRITY_FAILED", "Downloaded signing file checksum mismatch");
  await atomicWrite(file, bytes, { mode: 0o600, signal });
  return file;
}

/** Only read-only AGC operations may default to the personal team. */
export async function teamId(team: string | undefined, mode: "read" | "write", signal: AbortSignal) {
  signal.throwIfAborted();
  if (team) return team;
  if (mode === "read") return (await credentials("developer", signal)).userId;
  const list = (await teams(signal)).teams;
  invariant(list.length > 0, "EVIDENCE_MISSING", "The account returned no selectable developer teams; pass an explicit team after inspection");
  invariant(list.length === 1, "TEAM_AMBIGUOUS", `This account belongs to ${list.length} developer teams and no team was given`, { teams: list },
    "Do not choose on your own: ask the user which team to use, then call again with team=<id>");
  return list[0]!.id;
}

/** A refusal of the write is definitive. A failed read after a write never is. */
async function signingReceipt<T>(stage: string, phase: "submit" | "confirm", response: Promise<T>) {
  try { return await response; }
  catch (error) {
    if (phase === "submit" && error instanceof ToolError && ["SIGN_CLOUD_REJECTED", "AUTH_REQUIRED"].includes(error.code)) throw error;
    throw new ToolError("EFFECT_UNCERTAIN", `Cannot confirm AGC ${stage}`,
      { stage, phase, cause: (error as Error).message }, "Inspect the AGC inventory before any further write. Resume an automatic job to reconcile.");
  }
}

export async function listCertificates(team: string, signal?: AbortSignal) {
  const data = await request(team, CERTIFICATE_LIST, "POST", undefined, signal);
  invariant(Array.isArray(data.certList), "EVIDENCE_MISSING", "AGC returned no certificate inventory");
  const ids = new Set<string>();
  return (data.certList as { id: string; certName: string; certType: number; expireTime?: string; certObjectId: string }[])
    .map((c) => {
      invariant(c?.id && !ids.has(c.id) && c.certName && (c.certType === 1 || c.certType === 2), "EVIDENCE_MISSING", "Invalid or duplicate AGC certificate record");
      ids.add(c.id);
      return { id: c.id, name: c.certName, type: c.certType === 1 ? "debug" : "release", expires: c.expireTime, object: c.certObjectId };
    });
}

interface CertificatePlan { team: string; certName: string; beforeIds: string[]; type: "debug" | "release" }

export async function confirmCertificate(plan: CertificatePlan, signal?: AbortSignal) {
  const list = await signingReceipt("certificate", "confirm", listCertificates(plan.team, signal));
  const fresh = list.filter(c => c.name === plan.certName && !plan.beforeIds.includes(c.id));
  invariant(fresh.length === 1, "EFFECT_UNCERTAIN", "Cannot identify exactly one new certificate for this request", { matches: fresh.length });
  return fresh[0]!;
}

export async function issueCertificate(plan: CertificatePlan, csr: string, signal?: AbortSignal) {
  await signingReceipt("certificate", "submit", request(plan.team, "/api/cps/harmony-cert-manage/v1/cert/add", "POST",
    { csr, certName: plan.certName, certType: plan.type === "debug" ? "1" : "2" }, signal));
  return confirmCertificate(plan, signal);
}

export async function listDevices(team: string, signal?: AbortSignal) {
  const out: { id: string; udid: string; name: string }[] = [];
  const ids = new Set<string>(), udids = new Set<string>();
  let total: number | undefined;
  for (let page = 1; page <= 50; page++) {
    const data = await request(team, `/api/cps/device-manage/v1/device/list?encodeFlag=0&start=${page}&pageSize=100`, "GET", undefined, signal);
    const { list, totalCount } = data;
    invariant(Array.isArray(list) && Number.isSafeInteger(totalCount) && totalCount >= 0 && totalCount <= 5000 &&
      (total === undefined || total === totalCount) && out.length + list.length <= totalCount && (list.length || totalCount === 0),
      "EVIDENCE_MISSING", "Incomplete or inconsistent AGC device inventory", { page, received: out.length });
    total = totalCount;
    for (const d of list) {
      invariant(d?.id && typeof d.udid === "string" && d.udid.trim() && !ids.has(d.id) && !udids.has(d.udid.toUpperCase()),
        "EVIDENCE_MISSING", "Invalid or duplicate AGC device record", { page });
      ids.add(d.id); udids.add(d.udid.toUpperCase());
      out.push({ id: d.id, udid: d.udid, name: d.deviceName });
    }
    if (out.length === total) return out;
  }
  throw new ToolError("EVIDENCE_MISSING", "AGC device inventory exceeded the 50-page limit");
}
export async function deleteCertificate(team: string, id: string, signal?: AbortSignal) {
  // AGC answers success for unknown ids: check the list first, and confirm afterwards.
  const before = await listCertificates(team, signal);
  const cert = before.find((c) => c.id === id);
  invariant(cert, "NOT_FOUND", `No certificate ${id} in team ${team}`, { certificates: before.map((c) => ({ id: c.id, name: c.name, type: c.type })) });
  await request(team, "/api/cps/harmony-cert-manage/v1/cert/delete", "DELETE", { certIds: [id] }, signal);
  const still = (await listCertificates(team, signal)).some((c) => c.id === id);
  invariant(!still, "SIGN_CLOUD_REJECTED", `AGC still lists certificate ${id} after the delete`);
  return { deleted: id, name: cert.name, type: cert.type };
}

export interface SigningDevice { udid: string; deviceType: string }
export async function signingDevice(target: string, signal?: AbortSignal): Promise<SigningDevice> {
  const result = await shell(target, ["bm get -u && param get const.product.devicetype"], signal);
  signal?.throwIfAborted();
  const match = /^(?:udid of current device is\s*:\s*)?([a-f0-9]{64})\s+(\w+)$/i.exec(result.stdout.trim());
  const type = match?.[2]?.toLowerCase();
  const deviceType = type === "wearable" ? "2" : type === "tv" ? "3"
    : type && ["phone", "tablet", "2in1", "pc", "default"].includes(type) ? "4" : undefined;
  invariant(result.code === 0 && !result.truncated && !result.stderr.trim() && match && deviceType, "DEVICE_OUTPUT_INVALID",
    "Cannot verify the device UDID and type for signing", { target, code: result.code });
  return { udid: match[1]!.toUpperCase(), deviceType };
}

/** Only send missing registrations. Recovery is read-only, even if the original device disconnected. */
export async function registerDevices(team: string, devices: SigningDevice[], signal?: AbortSignal, reconcile = false) {
  const confirm = () => signingReceipt("devices", "confirm", listDevices(team, signal));
  let list = await (reconcile ? confirm() : listDevices(team, signal));
  const present = ({ udid }: SigningDevice) => list.some(d => d.udid.toUpperCase() === udid);
  const added = new Set<string>();
  for (const device of devices) {
    if (present(device)) continue;
    invariant(!reconcile, "EFFECT_UNCERTAIN", "The AGC inventory does not confirm all requested devices");
    const { udid, deviceType } = device;
    await signingReceipt("devices", "submit", request(team, "/api/cps/device-manage/v1/device/add", "POST",
      { udid, deviceName: `deveco_mcp_${udid.slice(0, 8)}`, deviceType }, signal));
    list = await confirm();
    invariant(present(device), "EFFECT_UNCERTAIN", "AGC has not confirmed the requested device registration");
    added.add(udid);
  }
  if (devices.length > 1 && added.size)
    invariant(devices.every(present), "EFFECT_UNCERTAIN", "A requested device disappeared during registration");
  return { list, added };
}

export async function registerDevice(team: string, target: string, signal?: AbortSignal) {
  const device = await signingDevice(target, signal);
  const { list, added } = await registerDevices(team, [device], signal);
  const { udid } = device, id = list.find(d => d.udid.toUpperCase() === udid)!.id;
  return added.has(udid) ? { registered: true, id, udid } : { registered: false, already: true, id, udid };
}

/* ------------------------------ itemized material ------------------------------ */

/** New keystore (.p12) with an ECC P-256 key. */
export async function generateKeypair(input: { out: string; password: string; alias?: string }, signal?: AbortSignal) {
  const out = path.resolve(input.out);
  invariant(!fs.existsSync(out), "CONFLICT", `${out} already exists`);
  invariant(input.password.length >= 6, "INVALID_INPUT", "keystore_password must have at least 6 characters");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  await signer(["generate-keypair", "-keyAlias", input.alias ?? "debugKey", "-keyAlg", "ECC", "-keySize", "NIST-P-256", "-keystoreFile", out, "-keystorePwd", input.password, "-keyPwd", input.password], signal);
  return { keystore: out, key_alias: input.alias ?? "debugKey" };
}

/** CSR for a key in a keystore (upload with certificate_create or in AGC). */
export async function generateCsr(input: { keystore: string; password: string; key_password?: string; alias?: string; out: string; subject?: string }, signal?: AbortSignal) {
  const out = path.resolve(input.out);
  invariant(!fs.existsSync(out), "CONFLICT", `${out} already exists`);
  await signer(["generate-csr", "-keyAlias", input.alias ?? "debugKey", "-subject", input.subject ?? "CN=DebugKey", "-signAlg", "SHA256withECDSA",
    "-keystoreFile", path.resolve(input.keystore), "-keystorePwd", input.password, "-keyPwd", input.key_password ?? input.password, "-outFile", out], signal);
  return { csr: out };
}

/** Create an AGC certificate from a CSR and download the .cer. */
export async function createCertificate(team: string, input: { csr: string; name: string; type: "debug" | "release"; out: string }, signal?: AbortSignal) {
  const out = path.resolve(input.out);
  invariant(!fs.existsSync(out), "CONFLICT", `${out} already exists`);
  invariant(fs.existsSync(path.resolve(input.csr)), "NOT_FOUND", `CSR file ${path.resolve(input.csr)} does not exist`, undefined, "Create one with sign action=csr");
  const before = await listCertificates(team, signal);
  invariant(!before.some(c => c.name === input.name), "CONFLICT", "AGC already has a certificate with this name");
  const cert = await issueCertificate({ team, certName: input.name, type: input.type, beforeIds: before.map(c => c.id) },
    fs.readFileSync(path.resolve(input.csr), "utf8"), signal);
  invariant(cert.type === input.type && cert.object, "SIGN_MATERIAL_INVALID", "New AGC certificate has the wrong type or lacks its download identifier");
  await download(team, cert.object, out, signal);
  return { certificate: cert.id, name: cert.name, type: cert.type, file: out };
}

/** Create a debug (registered devices) or release profile and download the .p7b. */
export async function createProfile(team: string, input: { bundle: string; certificate: string; type: "debug" | "release"; name?: string; acl?: string[]; out: string }, signal?: AbortSignal) {
  const out = path.resolve(input.out);
  invariant(!fs.existsSync(out), "CONFLICT", `${out} already exists`);
  const devices = input.type === "debug" ? (await listDevices(team, signal)).map((d) => d.id) : undefined;
  invariant(input.type === "release" || devices!.length, "DEVICE_UNAVAILABLE", "Debug profiles need registered devices (sign action=register_device)");
  const profile = await request(team, `/api/cps/provision-manage/v1/ide/${input.type === "debug" ? "test" : "real"}/provision/add`, "POST", {
    certList: [input.certificate], packageName: input.bundle, provisionName: input.name ?? `mcp_${input.type}_${Date.now().toString(36)}`,
    ...(devices ? { deviceList: devices } : {}), ...(input.acl?.length ? { aclPermissionList: input.acl } : {}),
  }, signal);
  invariant(profile.provisionFileUrl, "SIGN_CLOUD_REJECTED", "AGC returned no profile file");
  await download(team, profile.provisionFileUrl, out, signal);
  // The IDE provisioning endpoint (the one DevEco Studio's automatic signing uses) returns only the file
  // URL, no profile id (verified: response keys ret, provisionFileUrl); these profiles do not show up
  // in the AGC console's profile list, so there is nothing to track or delete.
  return { type: input.type, file: out, devices: devices?.length, note: "Created through the IDE signing endpoint: the profile file is all AGC returns; it is not listed in the AGC console" };
}

/** Delete a profile by the id shown in the AGC console (AGC does not report whether the id existed). */
export async function deleteProfile(team: string, id: string, signal?: AbortSignal) {
  invariant(/^\d{6,}$/.test(id), "INVALID_INPUT", `'${id}' is not an AGC profile id`, undefined, "Use the numeric id from the AGC console (证书、APP ID和Profile > Profile)");
  await request(team, `/api/cps/provision-manage/v1/provision/delete?${new URLSearchParams({ id })}`, "DELETE", undefined, signal);
  return { requested: id, note: "AGC accepted the delete request; it does not confirm whether a profile with this id existed" };
}

/* ------------------------------ ACL permissions ------------------------------ */

/**
 * ACL permissions a debug profile must declare: permissions the app requests (module.json5
 * requestPermissions in src/main and src/ohosTest) that the SDK marks system_basic + NORMAL +
 * provisionEnable (same rule as deveco-cli AclPermissionConfig, read from PermissionDefinitions.json).
 */
export function projectAclPermissions(modules: Pick<Module, "root" | "permissions">[], definitionsFile?: string) {
  const requested = new Set(modules.flatMap(m => [...m.permissions, ...(moduleManifest(m.root, "ohosTest")?.permissions ?? [])]));
  if (!requested.size) return { requested: [], acl: [] as string[] };
  const definitions = definitionsFile ?? path.join(toolchain().sdk, "default/openharmony/toolchains/lib/PermissionDefinitions.json");
  invariant(isFile(definitions), "TOOLCHAIN_MISSING", "SDK permission definitions are required for ACL selection", { file: definitions });
  let defs: Record<string, unknown>[];
  try { defs = JSON.parse(fs.readFileSync(definitions, "utf8")).definePermissions; }
  catch { throw new ToolError("SDK_DATA_INVALID", "Cannot read SDK permission definitions", { file: definitions }); }
  invariant(Array.isArray(defs) && defs.length && defs.every(d => typeof d?.name === "string"), "SDK_DATA_INVALID", "Invalid SDK permission definitions", { file: definitions });
  const aclNames = new Set(defs.filter((d) => d.availableLevel === "system_basic" && d.availableType === "NORMAL" && d.provisionEnable === true).map((d) => String(d.name)));
  return { requested: [...requested], acl: [...requested].filter((p) => aclNames.has(p)).sort() };
}
/* ---------------------------- one-shot auto signing ---------------------------- */

export async function signer(args: string[], signal?: AbortSignal) {
  const result = await run(toolCommand("signer", args), { signal, timeoutMs: 120000, allowFailure: true });
  const text = result.stdout + result.stderr;
  if (result.code !== 0 || /\bERROR\b|FAILED|Exception/.test(text)) {
    // hap-sign-tool prints "ERROR - \nERROR: <code> <reason>"; surface the reason itself.
    const reason = text.split("\n").map((l) => l.trim()).filter((l) => /^ERROR:|Error Message:|ERROR - \S/.test(l)).map((l) => l.replace(/^.*?ERROR\s*[-:]\s*/, "")).slice(0, 2).join("; ");
    const pwd = /password|passwd|keystore.*(load|incorrect)|mac check/i.test(text);
    throw new ToolError("SIGN_FAILED", `hap-sign-tool ${args[0]} failed${reason ? `: ${clip(reason, 300)}` : ""}`, { output: text.slice(-1200).replace(/-(keystorePwd|keyPwd)\s+\S+/g, "-$1 ***") },
      pwd ? "Check keystore_password / key_password and key_alias" : undefined);
  }
  return text;
}

/**
 * Equivalent of `devecocli signature generate` (and DevEco "Automatically generate signature"):
 * keypair+CSR -> debug certificate -> register connected devices -> debug profile ->
 * write signingConfigs (passwords encrypted with Studio material) into build-profile.json5.
 */
/**
 * The project's own signing, if any: build-profile signingConfigs for the product, or an
 * hvigorfile `overrides.signingConfig` (teams often keep material outside the repo that way).
 */
type SigningMaterial = { storeFile: string; storePassword: string; keyAlias: string; keyPassword: string; certpath: string; profile: string };
function projectSigning(root: string, product?: string) {
  const project = inspectProject(root, product);
  const profile = readJson5(path.join(project.root, "build-profile.json5")) as { app: { signingConfigs?: { name: string; material?: Partial<SigningMaterial> }[]; products?: { name: string; signingConfig?: string }[] } };
  const configName = profile.app.products?.find((p) => p.name === project.product)?.signingConfig;
  const entry = profile.app.signingConfigs?.find((c) => c.name === configName);
  return { root: project.root, product: project.product, configName, entry };
}
export function existingSigning(root: string, product?: string) {
  const { entry: inProfile } = projectSigning(root, product);
  if (inProfile?.material) return { source: "build-profile.json5", config: inProfile.name };
  for (const f of ["hvigorfile.ts", "hvigorfile.js"]) {
    const file = path.join(root, f);
    if (fs.existsSync(file) && /overrides[\s\S]{0,200}signingConfig\s*:/.test(fs.readFileSync(file, "utf8"))) return { source: f, config: "overrides.signingConfig" };
  }
  return undefined;
}

/* ------------------------------- local signing ------------------------------- */

export async function signPackage(input: { file: string; out: string; project?: string; product?: string; keystore?: string; keystore_password?: string; key_alias?: string; key_password?: string; cert?: string; profile?: string }, signal?: AbortSignal) {
  let material = { keystore: input.keystore, storePwd: input.keystore_password, alias: input.key_alias, keyPwd: input.key_password, cert: input.cert, profile: input.profile };
  if (Object.values(material).every((value) => value === undefined) && input.project) {
    const { root, product, configName, entry } = projectSigning(input.project, input.product);
    const context = { product, signing_config: configName ?? null, source: "build-profile.json5" };
    invariant(entry?.material, "SIGN_CONFIG_MISSING", `Product ${product} has no local signing material in its referenced signingConfig`, context,
      "Reference an existing signingConfig with material, or pass all explicit keystore/password/alias/cert/profile fields. DevEco automatic signing and hvigor overrides can sign builds without exposing material here; sign auto is only for explicitly creating new signing material.");
    const m = entry.material;
    const fields = ["storeFile", "storePassword", "keyAlias", "keyPassword", "certpath", "profile"] as const;
    const missing = fields.filter((key) => typeof m[key] !== "string" || !m[key]);
    invariant(!missing.length, "SIGN_MATERIAL_INVALID", "Referenced signingConfig has incomplete material", { ...context, missing },
      "Complete the referenced signingConfig material, or pass all explicit signing fields");
    const store = path.resolve(root, m.storeFile!);
    material = { keystore: store, storePwd: decryptPassword(m.storePassword!, store), alias: m.keyAlias, keyPwd: decryptPassword(m.keyPassword!, store), cert: path.resolve(root, m.certpath!), profile: path.resolve(root, m.profile!) };
  }
  invariant(material.keystore && material.storePwd && material.alias && material.keyPwd && material.cert && material.profile, "INVALID_INPUT", "Signing material incomplete: pass project with referenced signingConfigs material, or all keystore/keystore_password/key_alias/key_password/cert/profile fields");
  invariant(!fs.existsSync(input.out), "CONFLICT", `${input.out} already exists`);
  await signer(["sign-app", "-mode", "localSign", "-keyAlias", material.alias, "-keyPwd", material.keyPwd, "-appCertFile", material.cert, "-profileFile", material.profile,
    "-inFile", path.resolve(input.file), "-signAlg", "SHA256withECDSA", "-keystoreFile", material.keystore, "-keystorePwd", material.storePwd, "-outFile", path.resolve(input.out)], signal);
  return { signed: path.resolve(input.out), bytes: fs.statSync(input.out).size };
}

/** The JSON payload embedded in a signed profile (.p7b is DER; the content is plain JSON inside it). */
export function signedProfile(p7b: Buffer) {
  const text = p7b.toString("latin1");
  const start = text.indexOf('{"version-name"') >= 0 ? text.indexOf('{"version-name"') : text.search(/\{"[\w-]+":[^{}]*"bundle-info"|\{\s*"version-code"/);
  if (start < 0) return undefined;
  const end = new JsonObjectBoundary().scan(text, start);
  invariant(end > start, "SIGN_MATERIAL_INVALID", "Truncated signing profile");
  let payload: Record<string, any>;
  try { payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(p7b.subarray(start, end))); }
  catch { throw new ToolError("SIGN_MATERIAL_INVALID", "Invalid signing profile JSON"); }
  const date = (seconds?: number) => {
    if (seconds === undefined) return undefined;
    const time = new Date(seconds * 1000);
    invariant(Number.isFinite(seconds) && Number.isFinite(time.valueOf()), "SIGN_MATERIAL_INVALID", "Invalid profile validity period");
    return time.toISOString();
  };
  const until = payload.validity?.["not-after"];
  const summary = {
    type: payload.type, bundle: payload["bundle-info"]?.["bundle-name"], developer: payload["bundle-info"]?.["developer-id"],
    app_distribution: payload["app-distribution-type"], devices: payload["debug-info"]?.["device-ids"]?.length,
    valid_from: date(payload.validity?.["not-before"]), expires: date(until),
    expired: until === undefined ? undefined : until * 1000 < Date.now(), acl_permissions: payload.acls?.["allowed-acls"],
  };
  return { payload, summary };
}

/** Read the actual Stage manifest. A filename or signing profile alone cannot identify the payload. */
async function packageBundle(file: string, signal?: AbortSignal) {
  const { openPromise } = await import("yauzl");
  const zip = await openPromise(file, { lazyEntries: true, autoClose: false });
  let bundle: string | undefined;
  try {
    for await (const entry of zip.eachEntry()) {
      signal?.throwIfAborted();
      if (entry.fileName !== "module.json") continue;
      invariant(!bundle && entry.uncompressedSize > 0 && entry.uncompressedSize <= 8 * 1024 * 1024,
        "SIGN_MATERIAL_INVALID", "Duplicate or invalid package manifest");
      const parts: Buffer[] = [];
      for await (const part of await zip.openReadStreamPromise(entry)) parts.push(part);
      const bytes = Buffer.concat(parts);
      invariant(bytes.length === entry.uncompressedSize && crc32(bytes) === entry.crc32,
        "SIGN_MATERIAL_INVALID", "Corrupt package manifest");
      try { bundle = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))?.app?.bundleName; }
      catch { throw new ToolError("SIGN_MATERIAL_INVALID", "Invalid package manifest JSON"); }
      invariant(typeof bundle === "string" && bundle, "SIGN_MATERIAL_INVALID", "Package manifest has no app.bundleName");
    }
    return bundle;
  } finally { zip.close(); }
}

type VerifyOptions = { target?: string; bundle?: string };
async function profileChecks(profile: ReturnType<typeof signedProfile>, bundle: string | undefined, expected: VerifyOptions, signal?: AbortSignal) {
  const summary = profile?.summary;
  const match = (value: unknown) => !bundle || typeof value !== "string" || !value || value.includes("*")
    ? "unknown" : value === bundle ? "match" : "mismatch";
  const validity = summary?.expired ? "expired" : summary?.valid_from && Date.parse(summary.valid_from) > Date.now()
    ? "not_yet_valid" : summary?.valid_from && summary.expires ? "valid" : "unknown";
  const membership = async () => {
    if (summary?.type === "release") return "not_applicable";
    const debug = profile?.payload["debug-info"], ids = debug?.["device-ids"];
    if (summary?.type !== "debug" || !Array.isArray(ids) || !ids.length ||
        !ids.every(id => typeof id === "string" && /^[0-9a-f]{64}$/i.test(id)) ||
        debug["device-id-type"] !== undefined && !/^udid$/i.test(debug["device-id-type"])) return "unknown";
    const { resolveTarget } = await import("./device.js");
    const { udid } = await signingDevice(await resolveTarget(expected.target, signal), signal);
    return ids.some(id => id.toUpperCase() === udid) ? "listed" : "not_listed";
  };
  return { package_bundle: bundle, profile_bundle: match(summary?.bundle), profile_validity: validity,
    ...(expected.bundle && { expected_bundle: match(expected.bundle) }),
    ...(expected.target && { debug_device: await membership() }),
    device_trust: "not_verified" };
}

export async function verifyPackage(file: string, signal?: AbortSignal, expected: VerifyOptions = {}) {
  const input = path.resolve(file);
  invariant(fs.existsSync(input), "NOT_FOUND", `${input} does not exist`);
  const digest = expected.target || expected.bundle ? await fileSha256(input) : undefined;
  const assertUnchanged = async () => {
    signal?.throwIfAborted();
    const current = await fileSha256(input);
    signal?.throwIfAborted();
    invariant(current === digest, "CONFLICT", "Package changed during signature verification");
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deveco-verify-"));
  try {
    const result = await run(toolCommand("signer", ["verify-app", "-inFile", input, "-outCertChain", path.join(dir, "chain.cer"), "-outProfile", path.join(dir, "profile.p7b")]), { signal, timeoutMs: 120000, allowFailure: true });
    const text = result.stdout + "\n" + result.stderr;
    invariant(!result.truncated, "EVIDENCE_MISSING", "Incomplete SDK signature verification output");
    const unsigned = /\b(?:not signed|unsigned package|no signature|signature not found)\b/i.test(text);
    const verified = !unsigned && result.code === 0 && /verify-app success/i.test(text) && !/\b(?:ERROR|FAILED)\b/i.test(text);
    // Not signed / tampered is an answer, not a tool failure.
    if (!verified) {
      if (digest) await assertUnchanged();
      return { verified: false, reason: unsigned ? "SDK verify-app reported a missing signature"
        : "SDK verify-app did not confirm the signature", exit_code: result.code };
    }
    const profileFile = path.join(dir, "profile.p7b");
    const certs = fs.existsSync(path.join(dir, "chain.cer")) ? fs.readFileSync(path.join(dir, "chain.cer"), "utf8").match(/-----BEGIN CERTIFICATE-----/g)?.length : undefined;
    const profile = fs.existsSync(profileFile) ? signedProfile(fs.readFileSync(profileFile)) : undefined;
    let checks;
    if (digest) {
      try { checks = await profileChecks(profile, await packageBundle(input, signal), expected, signal); }
      finally { await assertUnchanged(); }
    }
    return { verified: true, certificate_chain: certs, profile: profile?.summary, ...(checks && { checks, sha256: digest }) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
