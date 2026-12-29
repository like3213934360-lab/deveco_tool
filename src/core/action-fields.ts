// Operation names shared by the action-specific help, validation and dispatch.
export const operations: Record<string, Record<string, string[]>> = {
  app: { list: ["offset", "limit"], info: ["bundle"], foreground: [], start: ["bundle", "ability", "module", "want"], stop: ["bundle"], uninstall: ["bundle", "allow_data_reset"], clear_cache: ["bundle"], clear_data: ["bundle", "allow_data_reset"], install: ["files", "replace", "user", "install_timeout", "wait", "request_key"] },
  file: { exists: ["remote"], delete: ["remote"] }, clipboard: { read: [], write: ["text"], clear: [] },
  font: { info: ["local"], install: ["local"], uninstall: ["name"] },
  screen: { size: [], status: [], wake: [], sleep: [], rotation: [], rotate: ["value"], rotation_lock: ["value"], sleeptime: ["value"], viewmode: ["value"] },
  system: { time: ["value"], timezone: ["value"], unlock: [], control_center: [], notification_center: [] },
  location: { enable: [], disable: [], set: ["local", "latitude", "longitude", "altitude", "speed", "bearing", "interval"] },
  network_sim: { list: [], presets: [], status: [], stop: [], start: ["scenario_id", "name", "up_bandwidth", "down_bandwidth", "up_latency", "down_latency", "up_drop", "down_drop"] },
  playback: { list: [], play: ["session_id", "bundle"], pause: ["session_id", "bundle"], next: ["session_id", "bundle"], previous: ["session_id", "bundle"],
    forward: ["session_id", "bundle"], rewind: ["session_id", "bundle"], seek: ["session_id", "bundle", "position_seconds"] },
};
export const foregroundGuide = "action=app operation=foreground: target only, no bundle/project.";
export function foregroundFields(tool: string, action: unknown, operation: unknown) {
  if (tool === "device" && action === "app" && operation === "foreground")
    return ["target", "operation", ...operations.app!.foreground!];
}

export const debugOps = ["attach", "cpu_profile", "status", "stop", "threads", "pause", "resume", "step_into", "step_over", "step_out", "stack", "vars", "eval", "set", "break_add", "break_remove", "break_list", "break_enable", "break_disable", "events"] as const;
export const lspOperations = ["hover", "definition", "declaration", "implementation", "references", "symbols", "workspace_symbols", "diagnostics", "completion", "signature", "call_hierarchy"] as const;

export const maxLayoutIssues = 200;
export const liveLayoutExclusions = ["source_lines", "project", "forms", "test_id", "step", "checklist_item"];
export function supportsLiveLayoutDetails(input: Record<string, unknown>) {
  return liveLayoutExclusions.every(key => input[key] === undefined);
}

const source = ["project", "product", "target", "bundle", "module", "output_path"];
const thread = ["session_id", "thread"];
const breakpoint = [...thread, "query", "file", "line", "all"];
const debugFields: Record<"start" | typeof debugOps[number], string[]> = {
  start: [...source, "modules", "ability", "skip_build", "stop_at_entry", "wait"],
  attach: [...source, "pid"],
  status: thread, threads: ["session_id"], stop: ["session_id"],
  cpu_profile: [...thread, "seconds", "limit"],
  pause: thread, resume: thread, step_into: thread, step_over: thread, step_out: thread,
  stack: [...thread, "frame", "limit"], vars: [...thread, "frame", "limit", "symbol"],
  eval: [...thread, "frame", "query"], set: [...thread, "frame", "query", "symbol"],
  break_add: [...thread, "file", "line", "column", "query", "text", "log_level", "log_expression", "hit_count", "disabled"],
  break_list: [...thread, "break_kind"], break_remove: [...breakpoint, "break_kind"],
  break_enable: breakpoint, break_disable: breakpoint,
  events: [...thread, "query", "wait", "line", "limit"],
};

export const debugParameters = ["op", ...new Set(Object.values(debugFields).flat())];

export function debugContract(op?: string) {
  if (!op || !Object.hasOwn(debugFields, op)) return;
  const required = ({
    attach: ["target"], start: ["project"], status: [],
    break_add: ["session_id", "file", "line"], eval: ["session_id", "query"], set: ["session_id", "query", "symbol"],
  } as Record<string, string[]>)[op] ?? ["session_id"];
  return { fields: ["op", ...debugFields[op as keyof typeof debugFields]], required };
}
