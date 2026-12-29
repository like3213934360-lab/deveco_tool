import { operations, debugContract, debugOps, foregroundFields, lspOperations, liveLayoutExclusions, maxLayoutIssues, supportsLiveLayoutDetails } from "../core/action-fields.js";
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
const explain = new Set(["frame_mode", "session_op", "checkpoints", "save_flow", "learn_flow", "grant", "manual_setup", "cpu_session", "allow_data_reset", "allow_commands", "review_sha256", "uninstall_first", "fix", "write",
  "clear", "update", "auto_accept_license", "force", "from", "to", "scope", "timeout_ms"]);
function concise(value: unknown, field: string): unknown {
  if (Array.isArray(value)) return value.map(v => concise(v, field));
  if (!isRecord(value)) return value;
  const result: Schema = {};
  for (const [k, v] of Object.entries(value)) {
    // A string constant or string-only enum already enforces the type. Keep choices inline
    // for hosts that do not dereference schemas, including repeated nested selectors.
    if (k === "type" && v === "string" && (typeof value.const === "string" ||
      Array.isArray(value.enum) && value.enum.length && value.enum.every(x => typeof x === "string"))) continue;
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
  if (name === "ui" && args.action === "layout" && view === "full" && args.limit === undefined && supportsLiveLayoutDetails(args))
    args.limit = maxLayoutIssues;
  return { args, view };
}

export function actionSchema(tool: ToolDef, action: string, required: string[], detail: boolean, op?: string) {
  const schema = schemaOf(tool);
  const foreground = foregroundFields(tool.name, action, op);
  const allowed = foreground ?? (tool.params && Object.hasOwn(tool.params,action) ? tool.params[action] : undefined);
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
  if (foreground) properties.operation = { type: "string", const: op };
  else if (tool.name === "device" && properties.operation) {
    const choices = operations[action] ? Object.keys(operations[action]) : {
      scenario: ["background","clear_data","grant","revoke"], fixture: ["prepare","inspect","cleanup"], profiler: ["info","status","clear_cache"],
    }[action];
    if (choices) properties.operation = { type: "string", enum: choices };
  }
  const conditions: Schema = {};
  if (op && tool.name === "code" && action === "debug") {
    const contract = debugContract(op);
    if (contract) {
      for (const key of Object.keys(properties)) {
        if (key !== "action" && key !== "view" && !contract.fields.includes(key)) delete properties[key];
      }
      properties.op = { type: "string", const: op };
      mandatory.push(...contract.required);
      if (op === "attach") {
        conditions.anyOf = [{ required: ["project"] }, { required: ["bundle"] }];
        conditions.dependentRequired = { product: ["project"], module: ["project"] };
      }
      if (op === "cpu_profile") properties.thread = { type: "integer", const: 0 };
      if (op === "status") conditions.dependentRequired = { thread: ["session_id"] };
      if (["break_remove", "break_enable", "break_disable"].includes(op)) {
        conditions.oneOf = [{ required: ["query"] }, { required: ["file", "line"] },
          { required: ["all"], properties: { all: { const: true } } }];
        conditions.dependentRequired = { file: ["line"], line: ["file"] };
        if (op === "break_remove") {
          conditions.if = { required: ["break_kind"] };
          conditions.then = { required: ["all"], properties: { all: { const: true } } };
        }
      }
    }
  }
  if (tool.name === "job" && action === "read") {
    conditions.oneOf = [{ required: ["artifact_id"] }, { required: ["artifact_ids"] }];
    conditions.if = { required: ["images"], properties: { images: { const: "changes" } } };
    conditions.then = { required: ["artifact_ids"], properties: { artifact_ids: { minItems: 2, maxItems: 2 } } };
  }
  if (isRecord(properties.assert)) {
    properties.assert = { ...properties.assert, oneOf: [{ required: ["visible"] }, { required: ["hidden"] }] };
  }
  if (tool.name === "ui") {
    if (action === "layout") {
      properties.limit = { ...properties.limit as Schema, maximum: maxLayoutIssues,
        description: `Live device issue details only. Default 20, view=full ${maxLayoutIssues}. Counts and verdict cover all issues.` };
      properties.selector = { ...properties.selector as Schema, minProperties: 1,
        not: { anyOf: [{ required: ["index"] }, { required: ["state"], properties: { state: { enum: ["present", "covered"] } } }] },
        description: "One visible root in the layout bundle. Labels issues inside, crossing or outside its subtree on this tree. No filtering or proof of occlusion. Omit bar_checks." };
      conditions.if = { anyOf: [{ required: ["limit"] }, { required: ["selector"] }] };
      conditions.then = { not: { anyOf: liveLayoutExclusions.map(field => ({ required: [field] })) } };
      conditions.not = { required: ["selector", "bar_checks"], properties: { bar_checks: { const: true } } };
    }
    // Match the action validator without making session_id mandatory for a status lookup.
    if (action === "session") conditions.anyOf = [
      { required: ["session_id"] },
      { required: ["session_op", "target"], properties: { session_op: { const: "status" } } },
    ];
    const alternatives = { act: ["op", "steps"], assert: ["visible", "hidden"], find: ["selector", "selectors"] }[action];
    if (alternatives) conditions.oneOf = alternatives.map(field => ({ required: [field] }));
    if (action === "act") {
      conditions.if = { required: ["smart"] };
      conditions.then = { not: { anyOf: ["wait", "request_key", "diff", "verify_change"].map(field => ({ required: [field] })) } };
    }
    if (["assert", "tree", "find"].includes(action)) {
      conditions.if = { required: ["session_id"] };
      conditions.then = {
        not: { anyOf: [{ required: ["window"] }, { required: ["display"] }] },
        ...(action === "tree" && { properties: { refs: { const: false }, all_windows: { const: false } } }),
      };
    }
    if (action === "find") conditions.not = { required: ["selectors", "timeout_ms"] };
  }
  const shared: Schema = {};
  const fields = normalize(properties, schema.$defs as Schema ?? {}, detail ? undefined : shared);
  return { type: "object", properties: fields, required: mandatory.filter(k => Object.hasOwn(properties, k)),
    additionalProperties: false, ...conditions, ...(Object.keys(shared).length ? { $defs: shared } : {}) };
}
