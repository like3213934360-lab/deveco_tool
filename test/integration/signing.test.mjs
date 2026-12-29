import { temporaryDirectory } from "../support/workspace.mjs";
// Local signing configuration and the real process runner; no SDK, home material or AGC access.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { importFixture } from "../support/bundle.mjs";
import { zipFixture } from "../support/zip.mjs";

const root = path.resolve(import.meta.dirname, "../.."), work = temporaryDirectory("deveco-signing-");
const bundle = path.join(work, "deveco-signing.mjs"), cli = path.join(work, "signer.cjs");
const udid = "AB".repeat(32), commands = path.join(work, "hdc.calls");
fs.writeFileSync(cli, `
  const fs=require('node:fs'), [tool,...args]=process.argv.slice(2);
  const arg=name=>args[args.indexOf(name)+1];
  if(tool==='hdc'){
    fs.appendFileSync(${JSON.stringify(commands)},args.join(' ')+'\\n');
    if(args.join(' ')==='list targets')console.log("target-1\\ntarget-2");
    else if(args.join(' ')==='-t target-1 shell bm get -u && param get const.product.devicetype')
      console.log('udid of current device is :\\n'+'ab'.repeat(32)+'\\nphone');
    else throw new Error('unexpected device command');
  } else if(args[0]==='verify-app'){
    const file=arg('-inFile'), data=JSON.parse(fs.readFileSync(file+'.json','utf8'));
    console.log('verify-app success');
    if(data.error)console.error('ERROR - '+data.error);
    if(data.profile)fs.writeFileSync(arg('-outProfile'), JSON.stringify(data.profile));
    if(data.mutate)fs.appendFileSync(file,'changed');
  } else fs.writeFileSync(arg('-outFile'),JSON.stringify(args));`);
const m = await importFixture(bundle, { stdin: { contents: `export * from './src/domains/sign.ts';export {signTool} from './src/tools/extra.ts';`, resolveDir: root }, plugins: [{ name: "local-signer", setup(b) {
    b.onResolve({ filter: /toolchain\.js$/ }, (a) => /\/domains\/(sign|device)\.ts$/.test(a.importer.replaceAll("\\", "/")) ? { path: "toolchain", namespace: "fixture" } : undefined);
    b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: `export function toolCommand(name,args){return {file:process.execPath,args:[${JSON.stringify(cli)},name,...args]}};export function toolchain(){throw new Error('unexpected SDK lookup')}` }));
  } }] });
after(() => { fs.rmSync(bundle, { force: true }); fs.rmSync(work, { recursive: true, force: true }); });

test("verify compares the signed payload, profile, expected bundle and selected debug device without disclosing IDs", async t => {
  const file = path.join(work, "probe.hap"), bundle = "com.example.probe";
  const profile = { "version-name": "2", type: "debug", "bundle-info": { "bundle-name": bundle },
    "debug-info": { "device-id-type": "udid", "device-ids": [udid] }, validity: { "not-before": 1, "not-after": 4102444800 } };
  const write = (data, manifest = { app: { bundleName: bundle } }) => {
    fs.writeFileSync(file, zipFixture({ "module.json": JSON.stringify(manifest) }));
    fs.writeFileSync(file + ".json", JSON.stringify(data));
  };
  const verify = (extra = { target: "target-1", bundle }) =>
    m.signTool.handler(m.signTool.schema.parse({ action: "verify", file, ...extra }), { signal: t.signal });
  assert.deepEqual(m.signTool.params.verify, ["file", "target", "bundle"]);
  write({ profile });
  assert.equal((await verify({})).verified, true);
  assert.equal(fs.existsSync(commands), false);
  const result = await verify();
  assert.equal(result.verified, true);
  assert.match(result.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(result.checks, { package_bundle: bundle, profile_bundle: "match", profile_validity: "valid",
    expected_bundle: "match", debug_device: "listed", device_trust: "not_verified" });
  assert.doesNotMatch(JSON.stringify(result), new RegExp(udid, "i"));
  write({ profile: { ...profile, "debug-info": { "device-ids": ["EF".repeat(32)] }, validity: { "not-after": 1 } } },
    { app: { bundleName: "com.example.other" } });
  const other = await verify();
  assert.equal(other.verified, true, "signature verification stays separate from device and app checks");
  assert.equal(other.checks.debug_device, "not_listed");
  assert.equal(other.checks.expected_bundle, "mismatch");
  assert.equal(other.checks.profile_bundle, "mismatch");
  assert.equal(other.checks.profile_validity, "expired");
  const before = fs.readFileSync(commands, "utf8");
  assert.equal(before.split("bm get -u").length, 3);
  for (const [details, expected] of [[{ ...profile, type: "release" }, "not_applicable"], [null, "unknown"],
    [{ ...profile, "debug-info": { "device-ids": ["malformed"] } }, "unknown"]]) {
    write({ profile: details });
    assert.equal((await verify()).checks.debug_device, expected);
  }
  write({ error: udid, profile });
  const invalid = await verify();
  assert.equal(invalid.verified, false);
  assert.doesNotMatch(JSON.stringify(invalid), new RegExp(udid, "i"));
  write({ error: "signature not found", profile });
  assert.match((await verify()).reason, /missing signature/);
  for (const error of ["signature not found", "invalid signature"]) {
    write({ error, profile, mutate: true });
    await assert.rejects(verify(), { code: "CONFLICT" });
  }
  write({ profile }, {});
  await assert.rejects(verify(), { code: "SIGN_MATERIAL_INVALID" });
  write({ profile, mutate: true });
  await assert.rejects(verify({ bundle }), { code: "CONFLICT" });
  assert.equal(fs.readFileSync(commands, "utf8"), before, "no implicit device lookup, AGC write or installation");
});

function project(products = [{ name: "phone", signingConfig: "debug" }], configs) {
  const dir = fs.mkdtempSync(path.join(work, "project-")), keystore = path.join(dir, "debug.p12");
  fs.writeFileSync(keystore, "fixture key");
  const password = m.encryptPassword("isolated password", keystore);
  const material = { storeFile: "debug.p12", storePassword: password, keyAlias: "debugKey", keyPassword: password, certpath: "debug.cer", profile: "debug.p7b" };
  const profile = { app: { products, signingConfigs: configs ?? [{ name: "debug", material }] } };
  fs.writeFileSync(path.join(dir, "build-profile.json5"), JSON.stringify(profile));
  return { dir, profile, material };
}
const input = (p, extra = {}) => ({ project: p.dir, file: path.join(p.dir, "unsigned.hap"), out: path.join(p.dir, "signed.hap"), ...extra });
function readArgs(file) {
  const args = JSON.parse(fs.readFileSync(file, "utf8")), values = {};
  for (let i = 1; i < args.length; i += 2) values[args[i]] = args[i + 1];
  return values;
}
const unchanged = (p, original) => { assert.equal(fs.readFileSync(path.join(p.dir, "build-profile.json5"), "utf8"), original); assert.equal(fs.existsSync(path.join(p.dir, "signed.hap")), false); };

test("local signing follows the selected product reference, including a sole non-default product", async () => {
  const p = project(), original = fs.readFileSync(path.join(p.dir, "build-profile.json5"), "utf8");
  assert.deepEqual(m.existingSigning(p.dir), { source: "build-profile.json5", config: "debug" });
  const result = await m.signPackage(input(p));
  const args = readArgs(result.signed);
  assert.equal(args["-keyAlias"], "debugKey"); assert.equal(args["-keystorePwd"], "isolated password"); assert.equal(args["-keyPwd"], "isolated password");
  assert.equal(args["-keystoreFile"], path.join(p.dir, "debug.p12")); assert.equal(args["-appCertFile"], path.join(p.dir, "debug.cer")); assert.equal(args["-profileFile"], path.join(p.dir, "debug.p7b"));
  assert.equal(fs.readFileSync(path.join(p.dir, "build-profile.json5"), "utf8"), original);
});

test("default and explicit products use their references; ambiguous or unknown products fail before signing", async () => {
  const p = project([{ name: "phone", signingConfig: "debug" }, { name: "watch", signingConfig: "wearable" }]);
  p.profile.app.signingConfigs.push({ name: "wearable", material: { ...p.material, keyAlias: "watchKey" } });
  const write = () => fs.writeFileSync(path.join(p.dir, "build-profile.json5"), JSON.stringify(p.profile)); write();
  const original = fs.readFileSync(path.join(p.dir, "build-profile.json5"), "utf8");
  for (const product of [undefined, "missing"]) await assert.rejects(m.signPackage(input(p, { product })), { code: "PRODUCT_AMBIGUOUS" });
  unchanged(p, original);
  const chosen = await m.signPackage(input(p, { product: "watch" })); assert.equal(readArgs(chosen.signed)["-keyAlias"], "watchKey");
  p.profile.app.products.push({ name: "default", signingConfig: "wearable" }); write();
  assert.deepEqual(m.existingSigning(p.dir), { source: "build-profile.json5", config: "wearable" });
  const selected = await m.signPackage(input(p, { out: path.join(p.dir, "default.hap") })); assert.equal(readArgs(selected.signed)["-keyAlias"], "watchKey");
});

test("missing reference and incomplete material report their source without creating or replacing signing", async () => {
  for (const configs of [[], [{ name: "phone", material: {} }], [{ name: "debug" }], [{ name: "debug", material: { keyAlias: "only-alias" } }]]) {
    const p = project(undefined, configs), original = fs.readFileSync(path.join(p.dir, "build-profile.json5"), "utf8");
    await assert.rejects(m.signPackage(input(p)), (e) => {
      assert.ok(["SIGN_CONFIG_MISSING", "SIGN_MATERIAL_INVALID"].includes(e.code));
      assert.equal(e.details.product, "phone"); assert.equal(e.details.signing_config, "debug"); assert.equal(e.details.source, "build-profile.json5");
      assert.match(e.hint, /explicit/); assert.doesNotMatch(JSON.stringify(e), /isolated password/); return true;
    });
    unchanged(p, original);
  }
});

test("explicit material works without project configuration and partial explicit input is never silently ignored", async () => {
  const p = project(undefined, []), original = fs.readFileSync(path.join(p.dir, "build-profile.json5"), "utf8");
  await assert.rejects(m.signPackage(input(p, { key_alias: "override" })), { code: "INVALID_INPUT" }); unchanged(p, original);
  const result = await m.signPackage(input(p, { keystore: path.join(p.dir, "explicit.p12"), keystore_password: "explicit password", key_alias: "explicitKey", key_password: "explicit key password", cert: "explicit.cer", profile: "explicit.p7b" }));
  const args = readArgs(result.signed); assert.equal(args["-keyAlias"], "explicitKey"); assert.equal(args["-keystorePwd"], "explicit password"); assert.equal(args["-keyPwd"], "explicit key password");
  assert.equal(fs.readFileSync(path.join(p.dir, "build-profile.json5"), "utf8"), original);
});

test("decrypting missing or corrupt DevEco material cannot generate replacement material", async () => {
  const p = project(), store = path.join(p.dir, "debug.p12"), encryption = path.join(p.dir, "material");
  fs.rmSync(encryption, { recursive: true });
  await assert.rejects(m.signPackage(input(p)), { code: "SIGN_MATERIAL_INVALID" }); assert.equal(fs.existsSync(encryption), false);
  assert.throws(() => m.decryptPassword("bad", store), { code: "SIGN_MATERIAL_INVALID" }); assert.equal(fs.existsSync(encryption), false);
  m.encryptPassword("isolated password", store);
  assert.throws(() => m.decryptPassword("bad", store), { code: "SIGN_MATERIAL_INVALID" }); assert.equal(fs.existsSync(path.join(p.dir, "signed.hap")), false);
});
