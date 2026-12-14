// Shared build contract. The launcher has no npm dependencies and never trusts package.json
// as the identity of compiled code. Source checkouts also bind the build to its exact inputs.
import fs from "node:fs";
import path from "node:path";
import { createHash, hash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";

export const digest = (bytes) => hash("sha256", bytes, "hex");
export const packageInfo = (root) => JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
export const leaseMarker = JSON.stringify({ lease_protocol: 1 });

// Reuse a bounded buffer: verifying source maps must not leave megabytes of dead Buffers
// resident in a long-lived server before its first GC. No timers or explicit GC are needed.
function hashFile(file, buffer, aggregate, relative) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    let length = fs.readSync(fd, buffer);
    if (!aggregate && length === size) return digest(buffer.subarray(0, length));
    const stream = aggregate ?? createHash("sha256");
    if (aggregate) stream.update(`${relative}\0${size}\0`);
    let total = 0;
    while (total < size && length) {
      stream.update(buffer.subarray(0, length));
      total += length;
      if (total < size) length = fs.readSync(fd, buffer);
    }
    if (total !== size) throw new Error(`File changed during hashing: ${file}`);
    if (!aggregate) return stream.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

export function sourceFingerprint(root) {
  const base = path.resolve(root) + path.sep;
  const files = ["package.json", "package-lock.json", "tools/build.mjs"];
  for (const dir of ["src", "bin", "resources", "templates", "knowledge"]) {
    for (const entry of fs.readdirSync(base + dir, { recursive: true, withFileTypes: true })) {
      const { name } = entry;
      if (name === ".DS_Store" || name === "Thumbs.db" || dir === "src" && !name.endsWith(".ts") || dir === "bin" && !name.endsWith(".mjs")) continue;
      const file = entry.parentPath + path.sep + name;
      if (entry.isFile() || entry.isSymbolicLink() && fs.statSync(file).isFile())
        files.push(file.slice(base.length).replaceAll(path.sep, "/"));
    }
  }
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (const file of files.sort()) hashFile(base + file, buffer, hash, file);
  return hash.digest("hex");
}

export function atomicWrite(file, text) {
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temporary, text);
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

class InvalidBuild extends Error {}

/** Missing or changed managed outputs require a new build. Source and filesystem errors propagate. */
export function checkoutBuild(root) {
  const fingerprint = sourceFingerprint(root);
  try { return verifyBuild(root, fingerprint); }
  catch (error) {
    if (error instanceof InvalidBuild || error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** Verify the complete immutable generation before allowing any code from it to run. */
export function verifyBuild(root, expectedFingerprint) {
  const raw = fs.readFileSync(path.join(root, "dist/current.json"), "utf8");
  let manifest;
  try { manifest = JSON.parse(raw); }
  catch (error) { throw new InvalidBuild("Invalid build manifest JSON", { cause: error }); }
  const generation = /^builds\/([a-f0-9]{64}-[a-f0-9]{12})\/cli\.js$/.exec(manifest?.entry ?? "");
  if (manifest?.schema !== 1 || !generation || !/^[a-f0-9]{64}$/.test(manifest.input_hash)
    || !generation[1].startsWith(`${manifest.input_hash}-`)
    || manifest.version !== packageInfo(root).version
    || (expectedFingerprint && manifest.input_hash !== expectedFingerprint))
    throw new InvalidBuild("Compiled build does not match this package/source checkout");
  const prefix = `builds/${generation[1]}/`;
  if (!manifest.files || typeof manifest.files !== "object" || Array.isArray(manifest.files)
    || !Object.hasOwn(manifest.files, manifest.entry)) throw new InvalidBuild("Incomplete build manifest");
  const buffer = Buffer.allocUnsafe(64 * 1024), dist = path.join(root, "dist") + path.sep;
  for (const [file, hash] of Object.entries(manifest.files)) {
    if (!file.startsWith(prefix) || /[\\\x00-\x1f]/.test(file)
      || file.split("/").some((part) => !part || part === ".." || part === ".") || !/^[a-f0-9]{64}$/.test(hash))
      throw new InvalidBuild(`Invalid build output: ${file}`);
    if (hashFile(dist + file, buffer) !== hash)
      throw new InvalidBuild(`Missing or changed build output: ${file}`);
  }
  return manifest;
}

/** Builders, launchers and collectors share one gate so a generation cannot vanish before leasing. */
export async function withBuildLock(root, action) {
  const lock = path.join(root, "dist/.build-lock"), deadline = Date.now() + 30000;
  for (;;) {
    try { fs.mkdirSync(lock); break; }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (Date.now() >= deadline) throw new Error(`Build is reserved: ${lock}. Inspect owner.json and the owning process; remove this lock only after confirming the builder stopped.`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  try {
    fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({ pid: process.pid }));
    return await action();
  } finally { fs.rmSync(lock, { recursive: true }); }
}

const claims = new Map();
export async function useGeneration(root, entry) {
  // Source-less packages contain one fixed generation and ship no builder/collector.
  if (!fs.existsSync(path.join(root, "src"))) return;
  root = fs.realpathSync(root);
  const key = `${root}|${entry}`;
  if (claims.has(key)) return;
  await withBuildLock(root, () => {
    if (claims.has(key)) return;
    if (!/^builds\/[a-f0-9]{64}-[a-f0-9]{12}\/cli\.js$/.test(entry) || !fs.existsSync(path.join(root, "dist", entry)))
      throw new Error("Build generation was retired; launch again through bin/deveco-mcp.mjs");
    const dir = path.join(root, "dist/.build-users");
    fs.mkdirSync(dir, { recursive: true });
    const lease = path.join(dir, `${process.pid}-${randomBytes(6).toString("hex")}.json`);
    fs.writeFileSync(lease, JSON.stringify({ pid: process.pid, generation: entry.split("/")[1] }));
    claims.set(key, lease);
    process.once("exit", () => fs.rmSync(lease, { force: true }));
  });
}

/** Called only under the build gate. PID reuse retains an extra generation rather than removing a live one. */
export function collectBuilds(root, current) {
  const dist = path.join(root, "dist"), users = path.join(dist, ".build-users");
  const keep = new Set([current.entry.split("/")[1]]);
  if (fs.existsSync(users)) for (const name of fs.readdirSync(users)) {
    const file = path.join(users, name);
    let lease;
    try { lease = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; } // The owner may exit after enumeration.
    if (!Number.isSafeInteger(lease.pid) || lease.pid <= 0 || !/^[a-f0-9]{64}-[a-f0-9]{12}$/.test(lease.generation))
      throw new Error(`Invalid build lease: ${file}`);
    try { process.kill(lease.pid, 0); keep.add(lease.generation); }
    catch (error) { if (error.code === "ESRCH") fs.rmSync(file, { force: true }); else throw error; }
  }
  const builds = path.join(dist, "builds");
  const candidates = fs.readdirSync(builds, { withFileTypes: true }).filter(entry => {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}-[a-f0-9]{12}$/.test(entry.name) || keep.has(entry.name)) return false;
    const marker = path.join(builds, entry.name, "runtime.json");
    const stat = fs.lstatSync(marker, { throwIfNoEntry: false });
    return stat?.isFile() && stat.size === leaseMarker.length && fs.readFileSync(marker, "utf8") === leaseMarker;
  });
  if (!candidates.length) return;

  // Orphaned workers can still read generation assets. Their command contains the build ID
  // even if the executable path is relative or the checkout is reached through another name.
  const { execFileSync } = createRequire(import.meta.url)("node:child_process");
  const commands = process.platform === "win32"
    ? execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object -ExpandProperty CommandLine"], { encoding: "utf8" })
    : execFileSync("ps", ["-axww", "-o", "command="], { encoding: "utf8" });
  const referenced = new Set(commands.match(/[a-f0-9]{64}-[a-f0-9]{12}/g));
  for (const { name } of candidates) if (!referenced.has(name)) fs.rmSync(path.join(builds, name), { recursive: true });
}
