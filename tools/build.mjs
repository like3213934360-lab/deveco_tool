// Build an immutable generation, then publish its pointer atomically. Running processes retain
// their generation, including lazy chunks, for their entire lifetime. File age is never a lease.
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { atomicWrite, digest, packageInfo, leaseMarker, sourceFingerprint, verifyBuild, withBuildLock, collectBuilds } from "../bin/runtime.mjs";

function ensureBridge(dist) {
  const bridge = path.join(dist, "cli.js"), text = '#!/usr/bin/env node\nimport "../bin/deveco-mcp.mjs";\n';
  if (!fs.existsSync(bridge) || fs.readFileSync(bridge, "utf8") !== text) atomicWrite(bridge, text);
  fs.chmodSync(bridge, 0o755);
}

export async function buildPackage(root) {
  const dist = path.join(root, "dist");
  fs.mkdirSync(path.join(dist, "builds"), { recursive: true });
  return withBuildLock(root, async () => {
    let current;
    try { current = verifyBuild(root, sourceFingerprint(root)); }
    catch (error) {
      // Missing, stale or damaged outputs are the launcher's existing rebuild contract.
      // Filesystem permission/I/O errors must not be reinterpreted as a cache miss.
      if (error.code && error.code !== "ENOENT") throw error;
      if (!error.code && !/^(Compiled build does not match|Incomplete build manifest|Invalid build output|Missing or changed build output)/.test(error.message) && !(error instanceof SyntaxError)) throw error;
    }
    if (current) { ensureBridge(dist); collectBuilds(root, current); return current; }
    current = await compilePackage(root, dist);
    collectBuilds(root, current);
    return current;
  });
}

async function compilePackage(root, dist) {
  const input_hash = sourceFingerprint(root);
  const { version } = packageInfo(root);
  const nonce = randomBytes(6).toString("hex");
  const generation = `builds/${input_hash}-${nonce}`;
  const staging = path.join(dist, "builds", `.staging-${nonce}`);
  try {
    await build({
      entryPoints: {
        cli: path.join(root, "src/cli.ts"),
        "input-scan-worker": path.join(root, "src/input-scan-worker.ts"),
        registry: path.join(root, "src/tools/index.ts"),
      }, outdir: staging,
      bundle: true, splitting: true, format: "esm", platform: "node", target: "node22",
      packages: "external", sourcemap: "linked", chunkNames: "chunks/[name]-[hash]", logLevel: "warning",
      define: { __DEVECO_BUILD__: JSON.stringify({ version, input_hash, generation }) },
    });
    // tools/list is on every connection's critical path. Keep schemas inside the same hashed
    // generation as their validators. A running host cannot mix a later catalog with old code.
    const { toolList } = await import(pathToFileURL(path.join(staging, "registry.js")).href);
    for (const profile of ["focused", "full"]) {
      fs.writeFileSync(path.join(staging, `tools-${profile}.json`), JSON.stringify(toolList(profile)));
    }
    fs.writeFileSync(path.join(staging, "runtime.json"), leaseMarker);
    for (const dir of ["resources", "templates", "knowledge"]) fs.cpSync(path.join(root, dir), path.join(staging, "assets", dir), { recursive: true, dereference: true, filter: (file) => ![".DS_Store", "Thumbs.db"].includes(path.basename(file)) });
    if (sourceFingerprint(root) !== input_hash) throw new Error("Source changed during build; no build was published");
    const files = {};
    for (const name of fs.readdirSync(staging, { recursive: true }).sort()) {
      const file = path.join(staging, String(name));
      if (fs.statSync(file).isFile()) files[`${generation}/${String(name).split(path.sep).join("/")}`] = digest(fs.readFileSync(file));
    }
    const manifest = { schema: 1, version, input_hash, entry: `${generation}/cli.js`, files };
    fs.renameSync(staging, path.join(dist, generation));
    atomicWrite(path.join(dist, "current.json"), JSON.stringify(manifest, null, 2) + "\n");
    // Existing hosts pointing at dist/cli.js enter the same gate without editing their settings.
    ensureBridge(dist);
    return verifyBuild(root, input_hash);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const started = performance.now();
  const manifest = await buildPackage(root);
  console.error(`built ${Object.keys(manifest.files).length} files (${manifest.version}, ${manifest.input_hash.slice(0, 12)}) in ${Math.round(performance.now() - started)} ms`);
}
