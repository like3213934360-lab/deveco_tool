import { operations, debugOps, lspOperations } from "../core/action-fields.js";
import { toolProfile } from "../core/limits.js";
import { z } from "zod";
import { invariant } from "../core/errors.js";
import { isRecord } from "../mcp.js";
import type { ToolDef } from "../registry.js";

type Schema = Record<string, unknown>;
export const profile = toolProfile();

// Keep direct fields for frequent tasks. Specialty calls still use their original tool, so a host
// can allow/deny individual tools without any cross-tool proxy. Flat calls remain compatible.
const direct: Record<string, string> = {
  project: "project product modules task mode preflight debug_line kind scope plan output target wait request_key allow_data_reset review_sha256 allow_commands",
  run: "project product target module ability mode run_mode then_flow hot_reload uninstall_first wait request_key",
  code: "project product query files file fix text op line column symbol language limit offset",
  device: "target bundle project operation command lines level from to grep clear write sql db allow_data_reset capture before after wait request_key",
  ui: "target bundle window display depth limit interactive refs ref op selector selectors steps visible hidden assert timeout_ms x y x2 y2 speed direction touch key text width diff save_flow project repeat update test_id review_id outcome wait request_key",
  ui_flow: "project query target id limit wait variables",
  sign: "project target team force wait", emulator: "name names boot_mode force auto_accept_license",
  diagnose: "project bundle target since_minutes file log",
};
const fields = new Map(Object.entries(direct).map(([k,v]) => [k, new Set(["action", ...v.split(" ")])]));
export const supportsView = (name: string) => ["job","run","project","doctor","ui","device","code"].includes(name);
const viewSchema = { type: "string", enum: ["summary", "normal", "full"], description: "Brief summaries or larger list pages. Explicit limit wins. Full keeps safety caps." };
const full = new WeakMap<ToolDef, Schema>();
// Expand local references for hosts that otherwise turn selector, nested steps and touch into unknown.
function inline(node: unknown, defs: Schema, stack: string[] = []): unknown {
  if (Array.isArray(node)) return node.map(v => inline(v, defs, stack));
  if (!isRecord(node)) return node;
  if (typeof node.$ref === "string") {
    const key = node.$ref.slice("#/$defs/".length);
    invariant(node.$ref.startsWith("#/$defs/") && Object.hasOwn(defs,key) && !stack.includes(key), "INVALID_SCHEMA", "Unsupported reference " + node.$ref);
    const { $ref, ...extras } = node;
    return { ...inline(defs[key],defs,[...stack,key]) as Schema, ...extras };
  }
  return Object.fromEntries(Object.entries(node).filter(([k,v]) => k !== "$defs" && k !== "$schema"
    && !(k === "minimum" && v === Number.MIN_SAFE_INTEGER) && !(k === "maximum" && v === Number.MAX_SAFE_INTEGER))
    .map(([k,v]) => [k,inline(v,defs,stack)]));
}
export function schemaOf(tool: ToolDef): Schema {
  const previous = full.get(tool);
  if (previous) return previous;
  const json = z.toJSONSchema(tool.schema, { io: "input" });
  const schema = inline(json,json.$defs ?? {}) as Schema;
  schema.additionalProperties = false;
  if (supportsView(tool.name)) (schema.properties as Schema).view = viewSchema;
  full.set(tool, schema);
  return schema;
}

export function publicSchema(tool: ToolDef, mode: "focused" | "full" = profile) {
  const schema = schemaOf(tool);
  const pinned = fields.get(tool.name);
  if (!pinned || mode === "full") return schema;
  const properties: Schema = {};
  for (const [k,v] of Object.entries(schema.properties as Schema)) {
    if (pinned.has(k) || (schema.required as string[] | undefined)?.includes(k) || k === "view") properties[k] = v;
  }
  properties.options = { type:"object", additionalProperties:true, description:"Other fields for this action only. Use discover query=tool.action for exact keys." };
  return { ...schema, properties };
}

// Consent flags must stay visible at the tool boundary, even inside a host's approval preview.
const explicitFlags = new Set(["allow_data_reset","allow_commands","review_sha256","uninstall_first","fix","write","clear","update","auto_accept_license","force"]);

export function unpack(name: string, input: Schema) {
  const args = { ...input };
  if (Object.hasOwn(args, "options") && profile === "focused" && fields.has(name)) {
    const options = args.options;
    delete args.options;
    invariant(isRecord(options), "INVALID_INPUT", "options must be an object");
    for (const [k,v] of Object.entries(options)) {
      invariant(!Object.hasOwn(args,k) && !["action","options","view","__proto__","constructor","prototype"].includes(k),
        "INVALID_INPUT", "Duplicate or reserved options field", { field:k });
      invariant(!explicitFlags.has(k) || !fields.get(name)?.has(k), "INVALID_INPUT",
        "Pass this authorization field at the top level", { field: k });
      args[k] = v;
    }
  }
  const view = supportsView(name) ? args.view : undefined;
  if (supportsView(name)) delete args.view;
  invariant(view === undefined || view === "normal" || view === "full" || view === "summary", "INVALID_INPUT", "view must be summary, normal or full");
  return { args, view };
}

export function actionSchema(tool: ToolDef, action: string, required: string[] = []) {
  const schema = schemaOf(tool);
  const allowed = tool.params && Object.hasOwn(tool.params,action) ? tool.params[action] : undefined;
  invariant(allowed || !action, "INVALID_INPUT", "Unknown action");
  const props = schema.properties as Schema;
  const advertised = publicSchema(tool).properties as Schema;
  const properties: Schema = {}, options: Schema = {};
  const mandatory = [...new Set([...(schema.required as string[] ?? []), ...required])];
  for (const [k,v] of Object.entries(props)) {
    if (k === "action") properties.action = { type: "string", const: action };
    else if (!allowed || allowed.includes(k) || k === "view") (Object.hasOwn(advertised,k) ? properties : options)[k] = v;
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
  const extra = mandatory.filter(k=>Object.hasOwn(options,k));
  if (Object.keys(options).length) properties.options = { type:"object", properties:options, required:extra, additionalProperties:false };
  const visible = mandatory.filter(k => Object.hasOwn(properties,k));
  if (extra.length) visible.push("options");
  return { type:"object", properties, required:visible, additionalProperties:false };
}

export function packExample(properties: Schema, sample: Schema) {
  const example: Schema = {}, options: Schema = {};
  for (const [k,v] of Object.entries(sample)) (Object.hasOwn(properties,k) ? example : options)[k] = v;
  if (Object.keys(options).length) example.options = options;
  return example;
}
