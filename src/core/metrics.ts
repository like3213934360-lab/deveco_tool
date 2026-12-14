import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes } from "node:crypto";
import type { ToolDef } from "../registry.js";

const capacity = 512;
const key = randomBytes(32);
export const counters = () => ({ hdc_calls: 0, agent_calls: 0, tree_captures: 0, screenshot_captures: 0, images_returned: 0 });
type Counters = ReturnType<typeof counters>;
export const measured = new AsyncLocalStorage<Counters>();
export function count(field: keyof Counters) {
  const current = measured.getStore();
  if (current) current[field]++;
}
type Sample = Counters & { operation: string; ms: number; bytes: number; error: boolean; invalid: boolean; digest: string };
const samples: Sample[] = [];

// Keep only registered operation names, timings, sizes and ephemeral keyed digests in RAM.
// These are tool RPC latencies, including waits, never claimed to be background job durations.
export function record(tool: ToolDef, input: Record<string, unknown>, start: number, bytes: number, error?: string, activity = counters()) {
  const action = typeof input.action === "string" && Object.hasOwn(tool.params ?? {}, input.action) ? input.action : "";
  const operation = action ? tool.name + "." + action : tool.name;
  const ms = Math.round((performance.now() - start) * 10) / 10;
  // A malformed deeply nested input can exceed the JSON encoder stack. Metrics must not turn
  // a normal validation error into an RPC error, or cause a request to be executed twice.
  let digest: string;
  try {
    digest = createHmac("sha256", key).update(tool.name).update(JSON.stringify(input)).digest("hex");
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    digest = randomBytes(32).toString("hex");
  }
  if (samples.length === capacity) samples.shift();
  samples.push({ ...activity, operation, ms, bytes, error: !!error, invalid: error === "INVALID_INPUT", digest });
}

function summarize(items: Sample[]) {
  const sorted = items.map(item => item.ms).sort((a,b) => a-b);
  const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1] ?? 0;
  const totals = counters();
  for (const key of Object.keys(totals) as (keyof Counters)[]) totals[key] = items.reduce((n, item) => n + item[key], 0);
  return { ...totals, calls: items.length, errors: items.filter(x => x.error).length, invalid_inputs: items.filter(x => x.invalid).length,
    repeated_requests: items.length - new Set(items.map(x => x.digest)).size,
    p50_ms: percentile(.5), p95_ms: percentile(.95), content_bytes: items.reduce((a,x) => a + x.bytes,0) };
}
export function statistics() {
  const groups = Map.groupBy(samples, x => x.operation);
  return { scope: "process", window_calls: capacity, unit: "tools/call (includes waits, excludes background work after response)",
    ...summarize(samples), operations: [...groups].map(([operation, items]) => ({ operation, ...summarize(items) }))
      .sort((a,b) => b.calls - a.calls || b.p95_ms - a.p95_ms) };
}
