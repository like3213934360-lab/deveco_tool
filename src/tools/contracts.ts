import { operations, debugOps, lspOperations } from "../core/action-fields.js";
import { toolProfile } from "../core/limits.js";
import { z } from "zod";
import { invariant } from "../core/errors.js";
import { isRecord } from "../mcp.js";
import type { ToolDef } from "../registry.js";

type Schema = Record<string, unknown>;
export const profile = toolProfile();

const supportsView = (name: string) => ["job","run","project","doctor","ui","device","code"].includes(name);
const viewSchema = { type: "string", enum: ["summary", "normal", "full"], description: "Brief summaries or larger list pages. Explicit limit wins. Full keeps safety caps." };
const schemas = new WeakMap<ToolDef, Schema>();
// Only compact discovery shares named shapes. Host tool inputs and detail=true always expand them.
function normalize(node: unknown, defs: Schema, shared?: Schema, stack: string[] = []): unknown {
  if (Array.isArray(node)) return node.map(v => normalize(v, defs, shared, stack));
  if (!isRecord(node)) return node;
  if (typeof node.$ref === "string") {
    const key = node.$ref.slice("#/$defs/".length);
    invariant(node.$ref.startsWith("#/$defs/") && Object.hasOwn(defs,key) && !stack.includes(key), "INVALID_SCHEMA", "Unsupported reference " + node.$ref);
    if (shared) {
      shared[key] ??= normalize(defs[key], defs, undefined, [key]);
      return node;
    }
    const { $ref, ...extras } = node;
    return { ...normalize(defs[key],defs,undefined,[...stack,key]) as Schema, ...extras };
  }
  return Object.fromEntries(Object.entries(node).filter(([k,v]) => k !== "$defs" && k !== "$schema"
    && !(k === "minimum" && v === Number.MIN_SAFE_INTEGER) && !(k === "maximum" && v === Number.MAX_SAFE_INTEGER))
    .map(([k,v]) => [k,normalize(v,defs,shared,stack)]));
}
function schemaOf(tool: ToolDef): Schema {
  const previous = schemas.get(tool);
  if (previous) return previous;
  const schema = z.toJSONSchema(tool.schema, { io: "input" }) as Schema;
  schema.additionalProperties = false;
  if (supportsView(tool.name)) (schema.properties as Schema).view = viewSchema;
  schemas.set(tool, schema);
  return schema;
}

// Both profiles expose the same keys, nested shapes and enums. Full constraints are always
// available through discover and enforced by the action's validator, independent of the profile.
const bounds = new Set(["minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems"]);
const explain = new Set(["manual_setup", "cpu_session", "allow_data_reset", "allow_commands", "review_sha256", "uninstall_first", "fix", "write",
  "clear", "update", "auto_accept_license", "force", "from", "to", "scope", "timeout_ms", "request_key"]);
function concise(value: unknown, field: string): unknown {
  if (Array.isArray(value)) return value.map(v => concise(v, field));
  if (!isRecord(value)) return value;
  const result: Schema = {};
  for (const [k, v] of Object.entries(value)) {
    // Pattern constraints (including map keys) remain in discover and the validator.
    if (k === "pattern" && typeof v === "string" || k === "propertyNames" && isRecord(v) && v.type === "string" && !v.enum) continue;
    if (k === "description" && typeof v === "string" && !explain.has(field)) continue;
    if (typeof v === "number" && bounds.has(k) && !["timeout_ms", "wait", "duration_ms", "limit"].includes(field)) continue;
    result[k] = concise(v, k);
  }
  return result;
}

export function publicSchema(tool: ToolDef, mode: "focused" | "full") {
  const raw = schemaOf(tool);
  const schema = normalize(raw, raw.$defs as Schema ?? {}) as Schema;
  return mode === "full" ? schema : concise(schema, "") as Schema;
}

export function requestView(name: string, input: Schema) {
  const args = { ...input };
  const view = supportsView(name) ? args.view : undefined;
  if (supportsView(name)) delete args.view;
  invariant(view === undefined || view === "normal" || view === "full" || view === "summary", "INVALID_INPUT", "view must be summary, normal or full");
  return { args, view };
}

export function actionSchema(tool: ToolDef, action: string, required: string[], detail: boolean) {
  const schema = schemaOf(tool);
  const allowed = tool.params && Object.hasOwn(tool.params,action) ? tool.params[action] : undefined;
  invariant(allowed || !action, "INVALID_INPUT", "Unknown action");
  const props = schema.properties as Schema;
  const properties: Schema = {};
  const mandatory = [...new Set([...(schema.required as string[] ?? []), ...required])];
  for (const [k,v] of Object.entries(props)) {
    if (k === "action") properties.action = { type: "string", const: action };
    else if (!allowed || allowed.includes(k) || k === "view") properties[k] = v;
  }
  // A merged enum covers multiple operations. A discovered action should only teach its own.
  if (tool.name === "code" && (action === "lsp" || action === "debug")) {
    properties.op = { type: "string", enum: action === "lsp" ? [...lspOperations, "status"] : ["start", ...debugOps] };
  }
  if (tool.name === "device" && properties.operation) {
    const choices = operations[action] ? Object.keys(operations[action]) : {
      scenario: ["background","clear_data","grant","revoke"], fixture: ["prepare","inspect","cleanup"], profiler: ["info","status","clear_cache"],
    }[action];
    if (choices) properties.operation = { type: "string", enum: choices };
  }
  const shared: Schema = {};
  const fields = normalize(properties, schema.$defs as Schema ?? {}, detail ? undefined : shared);
  return { type: "object", properties: fields, required: mandatory.filter(k => Object.hasOwn(properties, k)),
    additionalProperties: false, ...(Object.keys(shared).length ? { $defs: shared } : {}) };
}
