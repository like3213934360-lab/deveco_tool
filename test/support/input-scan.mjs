import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

/** @param {string} directory */
export function bundleInputScan(directory) {
  return build({ entryPoints: [fileURLToPath(new URL("../../src/input-scan-worker.ts", import.meta.url))],
    outfile: path.join(directory, "input-scan-worker.js"), bundle: true, format: "esm", platform: "node", packages: "external", logLevel: "error" });
}
