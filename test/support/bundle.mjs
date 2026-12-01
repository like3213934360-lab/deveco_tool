// Load the TypeScript source under test, keeping each suite's dependency boundaries.
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

/** @param {string} outfile @param {import("esbuild").BuildOptions} options */
export async function importFixture(outfile, options) {
  await build({ bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "error", ...options, outfile });
  return import(pathToFileURL(outfile).href);
}
