/** Follow local JSON Pointers in one advertised tools/list schema. */
function resolve(schema, root) {
  const seen = new Set();
  while (schema?.$ref !== undefined) {
    const ref = schema.$ref;
    if (typeof ref !== "string" || seen.has(ref)) return;
    seen.add(ref);
    if (ref === "#") { schema = root; continue; }
    if (!ref.startsWith("#/")) return;
    let pointer;
    try { pointer = decodeURIComponent(ref.slice(2)); } catch { return; }
    schema = root;
    for (const part of pointer.split("/")) {
      const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
      if (!schema || !Object.hasOwn(schema, key)) return;
      schema = schema[key];
    }
  }
  return schema;
}

export function verifyToolTarget(target, tools) {
  const [name, ...conditions] = target.split(/\s+/);
  const schema = tools.get(name);
  if (!schema) return [`tool ${name} missing`];
  const problems = [];
  for (const condition of conditions) {
    const [param, value] = condition.split("=");
    const path = param.split(".");
    let field = resolve(schema, schema);
    for (const key of path) {
      const props = field?.properties;
      field = props && Object.hasOwn(props, key) ? resolve(props[key], schema) : undefined;
    }
    if (!field) { problems.push(`${name}.${param} missing`); continue; }
    if (value === undefined) continue;
    const item = resolve(field.items, schema);
    const values = field.enum ?? item?.enum ?? (field.const === undefined ? undefined : [field.const]);
    // Existing top-level targets may pass literals to unrestricted string parameters.
    if (!values && path.length === 1) continue;
    if (!values?.includes(value)) problems.push(`${name}.${param} lacks value ${value}`);
  }
  return problems;
}
