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
export const debugOps = ["attach", "cpu_profile", "status", "stop", "threads", "pause", "resume", "step_into", "step_over", "step_out", "stack", "vars", "eval", "set", "break_add", "break_remove", "break_list", "break_enable", "break_disable", "events"] as const;
export const lspOperations = ["hover", "definition", "declaration", "implementation", "references", "symbols", "workspace_symbols", "diagnostics", "completion", "signature", "call_hierarchy"] as const;
