// Load the TypeScript source under test, keeping each suite's dependency boundaries.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

/** @param {string} outfile @param {import("esbuild").BuildOptions} options */
export function buildFixture(outfile, options) {
  return build({ bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "error", ...options, outfile });
}

/** @param {string} outfile @param {import("esbuild").BuildOptions} options */
export async function importFixture(outfile, options) {
  await buildFixture(outfile, options);
  return import(pathToFileURL(outfile).href);
}

/** @param {string} directory */
export function bundleInputScan(directory) {
  return buildFixture(path.join(directory, "input-scan-worker.js"), {
    entryPoints: [path.resolve(import.meta.dirname, "../../src/input-scan-worker.ts")],
  });
}
