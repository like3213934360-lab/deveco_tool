/** Shared wait/timeout limits and build metadata kept dependency-free so server startup never loads zod or json5 eagerly. */
export const MAX_WAIT_MS = 55000;
/** Keep a cold video start in one call. A second model turn may invalidate the frame. */
export const FRAME_WAIT_MS = 20000;
/** Long poll within the host timeout. A finished job returns immediately. */
export function jobWaitHint(job_id: string) {
  return { tool: "job", action: "wait", job_id, wait: 45000 } as const;
}
export function resourceWaitHint(resource: string) {
  return { tool: "job", action: "resources", resource, wait: 20000 } as const;
}
/** Budget of one synchronous UI call (assert, act steps): MAX_WAIT_MS minus room for the final dump/response. */
export const SYNC_WAIT_MS = MAX_WAIT_MS - 3000;

declare const __DEVECO_BUILD__: { version: string; input_hash: string; generation?: string };
export const buildInfo = typeof __DEVECO_BUILD__ === "undefined"
  ? { version: "0.0.0-dev", input_hash: "unbundled" } : __DEVECO_BUILD__;
export const version = buildInfo.version;

export function toolProfile() {
  const profile = process.env.DEVECO_TOOL_PROFILE ?? "focused";
  if (profile !== "focused" && profile !== "full") throw new Error("DEVECO_TOOL_PROFILE must be focused or full");
  return profile;
}
