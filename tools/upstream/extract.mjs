// Exhaustive capability extraction from upstream sources (no hand-picked lists).
//
// Item IDs (smallest granularity):
//   code:tool:<name>                       deveco-code tool (Tool.define / define)
//   code:tool:<name>:param:<p>             its Schema.Struct parameters
//   code:tool:<name>:enum:<p>=<v>          Schema.Literals values (incl. referenced const arrays)
//   cli:cmd:<path>                         deveco-cli command (commander tree, addCommand resolved)
//   cli:cmd:<path>:opt:<--flag>            .option / .requiredOption / new Option
//   cli:cmd:<path>:arg:<name>              .argument / new Argument / "<name>" in .command('x <name>')
//   cli:cmd:<path>:choice:<--flag|arg>=<v> .choices([...])
//   climcp:tool:<name>[:param:<p>|:enum:<p>=<v>]   deveco-cli bundled MCP server (toolRouter.add + zod)
//   code:skill:<name> / code:command:<name> / code:spec:<file> / code:agent:<name>
//   code:skill:hmos-design-to-arkts:{mode,source,capability}:<name>
//   cli:skill:<name>                       built-in CLI Skill manifest entries
//
// Usage: node tools/upstream/extract.mjs --code <deveco-code> --cli <deveco-cli> [--json]
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

/* ------------------------------- helpers ------------------------------- */

const read = (f) => fs.readFileSync(f, "utf8");
const walk = (dir, filter) => {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "node_modules" && e.name !== "test") out.push(...walk(p, filter)); }
    else if (filter(p)) out.push(p);
  }
  return out;
};
const isSrc = (p) => p.endsWith(".ts") && !p.endsWith(".test.ts") && !p.endsWith(".d.ts");

/** Index of the bracket that closes the one at `open` (skips strings/template literals/comments). */
export function matchBracket(text, open) {
  const pairs = { "(": ")", "[": "]", "{": "}" };
  const stack = [];
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") { i = text.indexOf("\n", i); if (i < 0) return -1; continue; }
    if (c === "/" && text[i + 1] === "*") { i = text.indexOf("*/", i + 2) + 1; continue; }
    if (c === "'" || c === '"' || c === "`") {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++;
      continue;
    }
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === ")" || c === "]" || c === "}") { if (stack.pop() !== c) return -1; if (!stack.length) return i; }
  }
  return -1;
}
const strings = (s) => [...s.matchAll(/['"`]([^'"`]+)['"`]/g)].map((m) => m[1]);
/** Resolve literal arrays and sets in the same file. */
const constArray = (text, name, seen = new Set()) => {
  if (seen.has(name)) return [];
  const m = new RegExp(`(?:const|let)\\s+${name}\\s*(?::[^=]+)?=\\s*(?:new Set\\(\\s*)?\\[`).exec(text);
  if (!m) return [];
  const start = m.index + m[0].length - 1;
  const body = text.slice(start, matchBracket(text, start) + 1);
  const spread = [...body.matchAll(/\.\.\.(\w+)/g)].flatMap(([, key]) => constArray(text, key, new Set([...seen, name])));
  return [...new Set([...strings(body), ...spread])];
};

/* ------------------------------ deveco-code ------------------------------ */

/** Resolve a tool id argument: string literal, local const, or `X.ToolID` from an imported module. */
function toolId(arg, text, file) {
  const lit = /^["']([\w-]+)["']$/.exec(arg);
  if (lit) return lit[1];
  const local = new RegExp(`const\\s+${arg}\\s*=\\s*["']([\\w-]+)["']`).exec(text);
  if (local) return local[1];
  const member = /^(\w+)\.(\w+)$/.exec(arg);
  if (member) {
    const imp = new RegExp(`import\\s+\\*\\s+as\\s+${member[1]}\\s+from\\s+["'](\\.[^"']+)["']`).exec(text)
      ?? new RegExp(`import\\s+\\{[^}]*\\b${member[1]}\\b[^}]*\\}\\s+from\\s+["'](\\.[^"']+)["']`).exec(text);
    const base = imp && path.resolve(path.dirname(file), imp[1]);
    for (const cand of base ? [`${base}.ts`, path.join(base, "index.ts"), base.replace(/\.js$/, ".ts")] : []) {
      if (fs.existsSync(cand)) {
        const v = new RegExp(`export\\s+const\\s+${member[2]}\\s*=\\s*["']([\\w-]+)["']`).exec(read(cand));
        if (v) return v[1];
      }
    }
  }
  return undefined;
}

function codeTools(root) {
  const items = [];
  const toolDir = path.join(root, "packages/opencode/src/tool");
  for (const file of walk(toolDir, isSrc)) {
    const text = read(file);
    for (const m of text.matchAll(/(?:Tool\.define|=\s*define)(?:<[\s\S]*?>)?\(\s*([\w.]+|["'][\w-]+["'])\s*,/g)) {
      const name = toolId(m[1], text, file);
      if (!name) continue;
      items.push(`code:tool:${name}`);
      // Parameters: the Schema.Struct passed as `parameters:` in the block following define(...)
      const open = text.indexOf("(", m.index);
      const block = text.slice(m.index, matchBracket(text, open) + 1);
      const paramVar = /parameters:\s*(\w+)/.exec(block)?.[1];
      if (!paramVar) continue;
      const decl = new RegExp(`(?:const|let)\\s+${paramVar}\\s*=\\s*Schema\\.Struct\\(`).exec(text);
      if (!decl) continue;
      const sOpen = decl.index + decl[0].length - 1;
      const struct = text.slice(sOpen + 1, matchBracket(text, sOpen));
      // top-level keys: "key: Schema..." at depth 1
      let depth = 0;
      for (let i = 0; i < struct.length; i++) {
        const c = struct[i];
        if ("([{".includes(c)) depth++;
        else if (")]}".includes(c)) depth--;
        else if (depth === 1 || (depth === 0 && /[\s{,]/.test(struct[i - 1] ?? " "))) {
          const km = /^([A-Za-z_]\w*):\s*Schema\./.exec(struct.slice(i));
          if (km && depth <= 1) {
            items.push(`code:tool:${name}:param:${km[1]}`);
            // Only this key's own schema expression (up to the next top-level key).
            const rest = struct.slice(i + km[1].length + 1);
            const nextKey = /,\s*\n\s*[A-Za-z_]\w*:\s*Schema\./.exec(rest);
            const tail = nextKey ? rest.slice(0, nextKey.index) : rest;
            const lit = /Schema\.Literals?\(\s*(\[[^\]]*\]|[A-Za-z_]\w*)/.exec(tail);
            if (lit) {
              const values = lit[1].startsWith("[") ? strings(lit[1]) : constArray(text, lit[1]);
              for (const v of values) items.push(`code:tool:${name}:enum:${km[1]}=${v}`);
            }
            i += km[0].length - 1;
          }
        }
      }
    }
  }
  return items;
}

function codeContent(root) {
  const items = [];
  const res = path.join(root, "packages/opencode/resources");
  const skills = path.join(res, "skills");
  for (const d of fs.existsSync(skills) ? fs.readdirSync(skills) : [])
    if (fs.existsSync(path.join(skills, d, "SKILL.md"))) items.push(`code:skill:${d}`);
  const design = path.join(skills, "hmos-design-to-arkts"), workflow = path.join(design, "scripts/workflow.mjs");
  const designId = "code:skill:hmos-design-to-arkts";
  if (fs.existsSync(workflow)) {
    const text = read(workflow);
    for (const [kind, name] of [["mode", "VALID_MODES"], ["source", "VALID_SOURCES"]]) {
      const values = constArray(text, name);
      if (!values.length) throw new Error(`Cannot inventory ${name} in ${workflow}`);
      for (const value of values) items.push(`${designId}:${kind}:${value}`);
    }
  }
  const capabilities = path.join(design, "references/capabilities");
  for (const name of fs.existsSync(capabilities) ? fs.readdirSync(capabilities) : []) {
    if (fs.existsSync(path.join(capabilities, name, "INSTRUCTIONS.md"))) items.push(`${designId}:capability:${name}`);
  }
  const sources = path.join(root, "packages/opencode/script/skill-sources.ts");
  if (fs.existsSync(sources)) for (const name of constArray(read(sources), "CLI_BUNDLED_SKILLS")) items.push(`code:skill:${name}`);
  for (const sub of ["commands", "templates"])
    for (const f of fs.existsSync(path.join(res, "spec", sub)) ? fs.readdirSync(path.join(res, "spec", sub)) : [])
      items.push(`code:spec:${sub}/${f}`);
  const cmdDir = path.join(root, "packages/opencode/src/command/template");
  for (const f of fs.existsSync(cmdDir) ? fs.readdirSync(cmdDir) : []) items.push(`code:command:${f.replace(/\.txt$/, "")}`);
  const commandIndex = path.join(root, "packages/opencode/src/command/index.ts");
  if (fs.existsSync(commandIndex)) {
    const text = read(commandIndex);
    const defaults = /\bconst Default\s*=\s*\{/.exec(text);
    if (defaults) {
      const open = defaults.index + defaults[0].length - 1;
      const names = new Map([...text.slice(open + 1, matchBracket(text, open)).matchAll(/\b(\w+):\s*['"]([\w-]+)['"]/g)].map((m) => [m[1], m[2]]));
      for (const m of text.matchAll(/\bcommands\[Default\.(\w+)\]\s*=/g)) if (names.has(m[1])) items.push(`code:command:${names.get(m[1])}`);
    }
  }
  const agent = path.join(root, "packages/opencode/src/agent/agent.ts");
  if (fs.existsSync(agent)) {
    const text = read(agent);
    for (const m of text.matchAll(/^\s{10}"?([a-z][\w-]*)"?:\s*\{\s*$/gm)) items.push(`code:agent:${m[1]}`);
  }
  return items;
}

/* ------------------------------- deveco-cli ------------------------------- */

// Handlers execute after CLI registration. Keep their receiver and the chain that follows.
function registrationText(src) {
  const parts = [];
  let from = 0;
  const skipHandlers = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "action") {
      skipHandlers(node.expression);
      parts.push(src.text.slice(from, node.arguments.pos));
      from = node.arguments.end;
    } else ts.forEachChild(node, skipHandlers);
  };
  skipHandlers(src);
  return parts.join("") + src.text.slice(from);
}

/**
 * Parse commander definitions. Each variable bound to a Command gets a node; chains of
 * `.command('x')` create children; `.addCommand(v)` / `.addCommand(new Command(...)...)` attach.
 */
export function cliCommands(cmdFiles, entryFile, sharedChoices = new Map()) {
  const nodes = new Map(); // id -> { name, opts:Set, args:Set, choices:Set, children:[] }
  const vars = new Map(); // `${file}:${var}` or exported name -> node id
  const exportsByFile = new Map();
  const files = new Map(cmdFiles.map((file) => [path.resolve(file), file]));
  const sources = new Map(cmdFiles.map(file => [file, ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true)]));
  const reference = (s) => /^\s*(\w+)(?:\s*\([\s\S]*\))?\s*$/.exec(s)?.[1];
  let seq = 0;
  const node = (name) => { const id = seq++; nodes.set(id, { name, opts: new Set(), args: new Set(), choices: new Set(), children: [] }); return id; };

  // Scan a command chain text: options / args / choices / subcommands (.command) / inline addCommand
  const scanChain = (file, text, id) => {
    // stop at the first .command( — it starts a child chain; process sequentially
    const re = /\.(option|requiredOption|argument|arguments|addOption|addArgument|command|addCommand|choices)\(/g;
    let current = id;
    let lastFlag = null;
    for (let m; (m = re.exec(text)); ) {
      const open = m.index + m[0].length - 1;
      const close = matchBracket(text, open);
      if (close < 0) break;
      const kind = m[1];
      const inner = text.slice(open + 1, close);
      const cur = nodes.get(current);
      if (kind === "command") {
        const spec = strings(inner)[0] ?? "";
        const [name, ...args] = spec.split(/\s+/);
        const child = node(name);
        for (const a of args) nodes.get(child).args.add(a.replace(/[<>[\]]|\.\.\./g, ""));
        cur.children.push(child);
        current = child;
        lastFlag = null;
      } else if (kind === "option" || kind === "requiredOption") {
        const flag = /['"`]([^'"`]+)['"`]/.exec(inner)?.[1];
        if (flag && flag.startsWith("-")) { const long = flag.match(/--[\w-]+/)?.[0] ?? flag.split(/[ ,]/)[0]; cur.opts.add(long); lastFlag = long; }
        else if (/^\.\.\.\w+/.test(inner.trim())) { // spread constant: .option(...DEVICE_FLAG)
          const c = new RegExp(`${inner.trim().slice(3)}\\s*=\\s*\\[\\s*['"]([^'"]+)`).exec(read(file))?.[1];
          if (c) { const long = c.match(/--[\w-]+/)?.[0]; if (long) { cur.opts.add(long); lastFlag = long; } }
        }
      } else if (kind === "addOption") {
        const flag = /new Option\(\s*['"`]([^'"`]+)/.exec(inner)?.[1] ?? null;
        const viaFn = /^\s*(\w+)\(/.exec(inner)?.[1];
        let long = flag?.match(/--[\w-]+/g)?.pop() ?? null;
        let choiceText = inner;
        if (!flag && viaFn) { // factory: function xOption() { return new Option('--x', ...).choices([...]) }
          const src = read(file);
          const fm = new RegExp(`function\\s+${viaFn}\\s*\\([^)]*\\)[^{]*\\{`).exec(src);
          if (fm) {
            const body = src.slice(fm.index, matchBracket(src, fm.index + fm[0].length - 1) + 1);
            long = /new Option\(\s*['"`]([^'"`]+)/.exec(body)?.[1]?.match(/--[\w-]+/g)?.pop() ?? null;
            choiceText = body;
          }
        }
        if (long) {
          cur.opts.add(long);
          const cm = /\.choices\(\s*(\[[^\]]*\]|[A-Za-z_]\w*)/.exec(choiceText);
          if (cm) {
            const local = cm[1].startsWith("[") ? strings(cm[1]) : constArray(read(file), cm[1]);
            for (const v of local.length ? local : sharedChoices.get(cm[1]) ?? []) cur.choices.add(`${long}=${v}`);
          }
        }
      } else if (kind === "argument" || kind === "arguments") {
        for (const a of (strings(inner)[0] ?? "").split(/\s+/).filter(Boolean)) cur.args.add(a.replace(/[<>[\]]|\.\.\./g, ""));
      } else if (kind === "addArgument") {
        const a = /new Argument\(\s*['"`]([^'"`]+)/.exec(inner)?.[1];
        if (a) {
          const argName = a.replace(/[<>[\]]|\.\.\./g, "");
          cur.args.add(argName);
          const cm = /\.choices\(\s*(\[[^\]]*\])/.exec(inner);
          if (cm) for (const v of strings(cm[1])) cur.choices.add(`${argName}=${v}`);
        }
      } else if (kind === "choices" && lastFlag) {
        for (const v of strings(inner)) cur.choices.add(`${lastFlag}=${v}`);
      } else if (kind === "addCommand") {
        const t = inner.trim();
        const ref = reference(t);
        if (ref) cur.children.push({ ref, file });
        else if (t.startsWith("new Command")) {
          const name = strings(t)[0];
          const child = node(name);
          cur.children.push(child);
          scanChain(file, t.slice(t.indexOf(")") + 1), child);
        }
      }
      re.lastIndex = kind === "addCommand" || kind === "addOption" || kind === "addArgument" || kind === "option" || kind === "requiredOption" ? close : re.lastIndex;
    }
    return current;
  };

  for (const [file, src] of sources) {
    const text = registrationText(src);
    // Exported command arrays, attached with `for (const cmd of commands) parent.addCommand(cmd)`.
    for (const m of text.matchAll(/(?:export\s+)?const\s+(\w+)\s*(?::\s*Command\[\])?\s*=\s*\[/g)) {
      const open = m.index + m[0].length - 1;
      const body = text.slice(open + 1, matchBracket(text, open));
      const commands = [...body.matchAll(/new Command\(\s*['"`]([\w-]+)['"`]\s*\)/g)];
      if (!commands.length) continue;
      const group = node(""); vars.set(`${file}:${m[1]}`, group);
      for (const [i, command] of commands.entries()) {
        const id = node(command[1]); nodes.get(group).children.push(id);
        scanChain(file, body.slice(command.index + command[0].length, commands[i + 1]?.index ?? body.length), id);
      }
    }
    // Root variables: const x = new Command('name')  |  export const x = new Command('name')
    for (const m of text.matchAll(/(?:export\s+)?(?:const|let)\s+(\w+)\s*=\s*new Command\(\s*['"`]([\w-]+)['"`]\s*\)/g)) {
      const id = node(m[2]);
      vars.set(`${file}:${m[1]}`, id);
      // chain directly following the declaration until the statement ends
      const stmtEnd = statementEnd(text, m.index + m[0].length);
      scanChain(file, text.slice(m.index + m[0].length, stmtEnd), id);
    }
    // Factories: function createXCommand() { ... new Command('x') ... return cmd }
    for (const m of text.matchAll(/function\s+(\w+)\s*\([^)]*\)\s*(?::\s*Command\s*)?\{/g)) {
      const bodyOpen = m.index + m[0].length - 1;
      const body = text.slice(bodyOpen, matchBracket(text, bodyOpen) + 1);
      const cm = /new Command\(\s*['"`]([\w-]+)['"`]\s*\)/.exec(body);
      if (!cm || vars.has(`${file}:${m[1]}`)) continue;
      const id = node(cm[1]);
      vars.set(`${file}:${m[1]}`, id);
      scanChain(file, body.slice(cm.index + cm[0].length), id);
    }
    // Statements continuing a variable (in source order, so aliases resolve):
    //   `x\n  .command('y')...;`   or   `const y = x\n  .command('z')...;` (y aliases the new child)
    for (const m of text.matchAll(/^(?:(?:const|let)\s+(\w+)\s*=\s*)?(\w+)\s*\n?\s*\.(\w+)\(/gm)) {
      const id = vars.get(`${file}:${m[2]}`);
      if (id === undefined) continue;
      const start = m.index + m[0].length - m[3].length - 2;
      const before = nodes.get(id).children.length;
      scanChain(file, text.slice(start, statementEnd(text, start)), id);
      if (m[1] && m[3] === "command") {
        const child = nodes.get(id).children[before];
        if (typeof child === "number") vars.set(`${file}:${m[1]}`, child);
      }
    }
    const def = /export\s+default\s+(\w+)/.exec(text)?.[1];
    for (const m of text.matchAll(/for\s*\(\s*const\s+(\w+)\s+of\s+(\w+)\s*\)\s*\{?\s*(\w+)\.addCommand\(\s*\1\s*\)/g)) {
      const parent = vars.get(`${file}:${m[3]}`);
      if (parent !== undefined) nodes.get(parent).children.push({ ref: m[2], file });
    }
    exportsByFile.set(file, { def, named: [...text.matchAll(/export\s+(?:const|function)\s+(\w+)/g)].map((x) => x[1]) });
  }

  // Follow the static registration helpers used by the newer CLI. Inspect ASTs only:
  // do not load upstream modules or inspect action callbacks as registrations.
  const constantsBySource = new Map();
  const constantsOf = src => {
    if (!constantsBySource.has(src)) {
      const constants = new Map();
      for (const statement of src.statements) if (ts.isVariableStatement(statement)) {
        for (const d of statement.declarationList.declarations)
          if (ts.isIdentifier(d.name) && d.initializer) constants.set(d.name.text, d.initializer);
      }
      constantsBySource.set(src, constants);
    }
    return constantsBySource.get(src);
  };
  const unwrap = (n) => n && (ts.isAsExpression(n) || ts.isParenthesizedExpression(n) || ts.isSatisfiesExpression(n) ? unwrap(n.expression) : n);
  const literal = (n, values, depth = 0) => {
    n = unwrap(n);
    if (!n || depth > 8) return undefined;
    if (ts.isStringLiteral(n)) return n.text;
    if (ts.isIdentifier(n)) return values.has(n.text) ? values.get(n.text) : literal(constantsOf(n.getSourceFile()).get(n.text), values, depth + 1);
    if (ts.isArrayLiteralExpression(n)) return n.elements.map((entry) => literal(entry, values, depth + 1));
    if (ts.isObjectLiteralExpression(n)) {
      const fields = Object.create(null);
      for (const p of n.properties) {
        if (ts.isPropertyAssignment(p)) fields[p.name.text] = literal(p.initializer, values, depth + 1);
        if (ts.isSpreadAssignment(p)) Object.assign(fields, literal(p.expression, values, depth + 1));
      }
      return fields;
    }
    if (ts.isBinaryExpression(n)) {
      const left = literal(n.left, values, depth + 1), right = literal(n.right, values, depth + 1);
      if (n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) return left === undefined || right === undefined ? undefined : left === right;
      if (n.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken) return left === undefined || right === undefined ? undefined : left !== right;
      if (n.operatorToken.kind === ts.SyntaxKind.BarBarToken) return left === true || right === true ? true : left === false && right === false ? false : undefined;
    }
    return undefined;
  };

  // Resolve catalog commands before following imports, independent of file order.
  let profilerCatalog;
  for (const [file, src] of sources) {
    for (const [name, init] of constantsOf(src)) {
      if (!ts.isCallExpression(init) || init.expression.getText(src) !== "assembleProfilerCommand") continue;
      if (!profilerCatalog) {
        const catalog = path.join(path.dirname(entryFile), "profiler/introspect/catalog.ts");
        const source = ts.createSourceFile(catalog, read(catalog), ts.ScriptTarget.Latest, true);
        profilerCatalog = literal(constantsOf(source).get("NATIVE_COMMAND_CATALOG"), new Map());
      }
      const [route, spec] = init.arguments.map(arg => literal(arg, new Map()));
      const [domain, leaf = domain] = route?.split(" ") ?? [];
      const group = profilerCatalog?.find(d => d.domain === domain);
      const command = group?.commands.find(c => c.name === leaf);
      if (!command || !spec || command.params.some(p => !p?.name) ||
          spec.extraOptions?.some(option => !option?.flags) || (spec.argument && !spec.argument.flags))
        throw new Error(`Unresolved profiler registration: ${name}`);
      const id = node(leaf);
      vars.set(`${file}:${name}`, id);
      for (const param of command.params) nodes.get(id).opts.add("--" + param.name);
      for (const extra of spec.extraOptions ?? []) scanChain(file, `.option(${JSON.stringify(extra.flags)})`, id);
      if (spec.argument) scanChain(file, `.argument(${JSON.stringify(spec.argument.flags)})`, id);
    }
  }

  for (const [file, src] of sources) {
    const functions = new Map(src.statements.filter(ts.isFunctionDeclaration).filter((fn) => fn.name && fn.body).map((fn) => [fn.name.text, fn]));
    const constants = constantsOf(src);
    const attached = (expr, bindings, values, depth, chains) => {
      expr = unwrap(expr);
      if (!expr || !ts.isCallExpression(expr)) return undefined;
      if (ts.isIdentifier(expr.expression)) {
        const fn = functions.get(expr.expression.text), target = expr.arguments[0];
        const id = target && ts.isIdentifier(target) ? bindings.get(target.text) : undefined;
        // A helper can also capture its command from module scope, taking just the task name.
        const closure = fn && typeof literal(target, values) === "string" && /\.command\s*\(/.test(fn.body.getText(src));
        if (fn && (id !== undefined || closure) && depth < 12) {
          const args = new Map(top), childValues = new Map(values);
          for (const [i, param] of fn.parameters.entries()) if (ts.isIdentifier(param.name)) {
            const arg = expr.arguments[i];
            args.delete(param.name.text);
            if (arg && ts.isIdentifier(arg) && bindings.has(arg.text)) args.set(param.name.text, bindings.get(arg.text));
            childValues.set(param.name.text, literal(arg, values));
          }
          visit(fn.body, args, childValues, depth + 1, true);
        }
        return undefined;
      }
      if (!chains) return undefined;
      const parts = [];
      for (; ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression); expr = expr.expression.expression) {
        const name = expr.expression.name.text;
        if (name === "action") continue;
        const args = [...expr.arguments].map((arg, i) => name === "command" && i === 0 && typeof literal(arg, values) === "string"
          ? JSON.stringify(literal(arg, values)) : arg.getText(src));
        if (name !== "command" || typeof literal(expr.arguments[0], values) === "string") parts.unshift(`.${name}(${args.join(",")})`);
      }
      const id = ts.isIdentifier(expr) ? bindings.get(expr.text) : undefined;
      if (id === undefined || !parts.length) return undefined;
      return scanChain(file, parts.join(""), id);
    };
    const visit = (s, bindings, values, depth, chains) => {
      if (ts.isBlock(s)) for (const child of s.statements) visit(child, bindings, values, depth, chains);
      else if (ts.isExpressionStatement(s)) attached(s.expression, bindings, values, depth, chains);
      else if (ts.isVariableStatement(s) && chains) for (const d of s.declarationList.declarations) {
        const id = attached(d.initializer, bindings, values, depth, chains);
        if (id !== undefined && ts.isIdentifier(d.name)) bindings.set(d.name.text, id);
      }
      else if (ts.isIfStatement(s)) {
        const test = literal(s.expression, values);
        if (test !== false) visit(s.thenStatement, new Map(bindings), values, depth, true);
        if (s.elseStatement && test !== true) visit(s.elseStatement, new Map(bindings), values, depth, true);
      }
      else if (ts.isForOfStatement(s) && ts.isVariableDeclarationList(s.initializer)) {
        const list = literal(s.expression, values), name = s.initializer.declarations[0]?.name;
        if (!Array.isArray(list) || !name || !list.length) return;
        for (const [loopIndex, item] of list.entries()) {
          const loop = new Map(values);
          const nested = new Map(bindings);
          const element = ts.isArrayLiteralExpression(s.expression) && s.expression.elements[loopIndex];
          if (ts.isIdentifier(name) && element && ts.isIdentifier(element) && bindings.has(element.text))
            nested.set(name.text, bindings.get(element.text));
          if (ts.isIdentifier(name)) loop.set(name.text, item);
          else for (const [i, element] of name.elements.entries()) if (ts.isBindingElement(element) && ts.isIdentifier(element.name)) {
            const key = ts.isArrayBindingPattern(name) ? i : element.propertyName?.text ?? element.name.text;
            loop.set(element.name.text, item?.[key]);
          }
          visit(s.statement, nested, loop, depth, true);
        }
      }
    };
    const top = new Map([...vars].filter(([key]) => key.startsWith(`${file}:`)).map(([key, id]) => [key.slice(file.length + 1), id]));

    // Some roots dispatch by argument shape. Only follow reachable parseAsync calls on
    // imported Commander instances. Other expressions inside action callbacks do not register tools.
    const imports = new Map();
    for (const s of src.statements) {
      if (!ts.isImportDeclaration(s) || !s.importClause || !ts.isStringLiteral(s.moduleSpecifier)) continue;
      const target = files.get(path.resolve(path.dirname(file), s.moduleSpecifier.text.replace(/\.js$/, ".ts")));
      const def = target && exportsByFile.get(target)?.def;
      if (def && s.importClause.name) imports.set(s.importClause.name.text, vars.get(target + ":" + def));
      const named = s.importClause.namedBindings;
      if (target && named && ts.isNamedImports(named)) for (const spec of named.elements) {
        const id = vars.get(target + ":" + (spec.propertyName ?? spec.name).text);
        if (id !== undefined) imports.set(spec.name.text, id);
      }
    }
    const bindings = new Map([...imports, ...top]);
    for (const s of src.statements) visit(s, bindings, new Map(), 0, false);
    for (const [name, init] of constants) {
      const parent = top.get(name);
      if (parent === undefined || !imports.size) continue;
      const visited = new Set();
      const routes = n => {
        if (ts.isCallExpression(n)) {
          const callee = n.expression;
          if (ts.isIdentifier(callee) && callee.text === "withLocalProfilerTelemetry") {
            const handler = n.arguments[1];
            if (handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler))) routes(handler.body);
          }
          if (ts.isIdentifier(callee) && functions.has(callee.text) && !visited.has(callee.text)) {
            visited.add(callee.text);
            routes(functions.get(callee.text).body);
          }
          if (ts.isPropertyAccessExpression(callee) && callee.name.text === "parseAsync" && ts.isIdentifier(callee.expression)) {
            const child = imports.get(callee.expression.text);
            if (child !== undefined && child !== parent) nodes.get(parent).children.push(child);
          }
        }
        if (!ts.isFunctionLike(n)) ts.forEachChild(n, routes);
      };
      for (let expr = init; ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression); expr = expr.expression.expression) {
        const handler = expr.arguments[0];
        if (expr.expression.name.text === "action" && handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler))) routes(handler.body);
      }
    }
    for (const [name, fn] of functions) {
      const ret = fn.body.statements.find(ts.isReturnStatement)?.expression;
      if (!ret || !ts.isIdentifier(ret) || !top.has(ret.text)) continue;
      const id = top.get(ret.text);
      if (!fn.body.statements.filter(ts.isVariableStatement).some((s) => s.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === ret.text && /^new Command\(/.test(d.initializer?.getText(src) ?? "")))) continue;
      vars.set(`${file}:${name}`, id);
      visit(fn.body, new Map([[ret.text, id]]), new Map(), 0, true);
    }
  }

  // Resolve addCommand references across files (imports by name).
  const resolveRef = (ref, fromFile) => {
    const local = vars.get(`${fromFile}:${ref}`);
    if (local !== undefined) return local;
    for (const [file, ex] of exportsByFile) {
      if (ex.named.includes(ref) && vars.has(`${file}:${ref}`)) return vars.get(`${file}:${ref}`);
    }
    // default import: `import x from './file.js'`
    const imp = new RegExp(`import\\s+${ref}\\s+from\\s+['"](\\.[\\w./-]+)\\.js['"]`).exec(read(fromFile));
    if (imp) {
      const target = files.get(path.resolve(path.dirname(fromFile), `${imp[1]}.ts`));
      const def = target && exportsByFile.get(target)?.def;
      if (def) return vars.get(`${target}:${def}`);
    }
    // any file defining this exported factory/variable
    for (const [key, id] of vars) if (key.endsWith(`:${ref}`)) return id;
    return undefined;
  };
  for (const n of nodes.values())
    n.children = n.children.map((c) => (typeof c === "number" ? c : resolveRef(c.ref, c.file))).filter((c) => c !== undefined);

  // Collect direct registrations and [path, command] tables before platform
  // filtering. Do not count unused tables or registrations inside callbacks.
  const entry = sources.get(entryFile) ?? ts.createSourceFile(entryFile, read(entryFile), ts.ScriptTarget.Latest, true);
  const declarations = constantsOf(entry), roots = new Set();
  const addRoot = expression => {
    const ref = reference(expression.getText(entry));
    const id = ref && resolveRef(ref, entryFile);
    if (id === undefined) throw new Error(`Unresolved CLI root: ${expression.getText(entry)}`);
    roots.add(id);
  };
  const register = (node, binding) => {
    if (ts.isFunctionLike(node)) return;
    if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
      const pattern = node.initializer.declarations[0]?.name;
      if (pattern && ts.isArrayBindingPattern(pattern) && ts.isIdentifier(node.expression)) {
        const table = unwrap(declarations.get(node.expression.text));
        if (table && ts.isArrayLiteralExpression(table)) return register(node.statement, { pattern, rows: table.elements });
      }
    }
    if (ts.isCallExpression(node) && node.expression.getText(entry) === "program.addCommand") {
      const arg = node.arguments[0];
      const index = binding?.pattern.elements.findIndex(e => e.name?.text === arg.getText(entry)) ?? -1;
      if (index < 0) return addRoot(arg);
      for (const row of binding.rows) {
        if (!ts.isArrayLiteralExpression(row) || !row.elements[index])
          throw new Error(`Unresolved CLI registration: ${row.getText(entry)}`);
        addRoot(row.elements[index]);
      }
      return;
    }
    ts.forEachChild(node, child => register(child, binding));
  };
  register(entry);

  const items = [];
  const visit = (id, prefix, seen) => {
    if (seen.has(id)) return;
    seen.add(id);
    const n = nodes.get(id);
    if (!n.name) { for (const c of n.children) visit(c, prefix, new Set(seen)); return; }
    const p = prefix ? `${prefix} ${n.name}` : n.name;
    items.push(`cli:cmd:${p}`);
    for (const o of n.opts) if (!["--help", "--version"].includes(o)) items.push(`cli:cmd:${p}:opt:${o}`);
    for (const a of n.args) items.push(`cli:cmd:${p}:arg:${a}`);
    for (const c of n.choices) items.push(`cli:cmd:${p}:choice:${c}`);
    for (const c of n.children) visit(c, p, new Set(seen));
  };
  for (const r of roots) visit(r, "", new Set());
  return items;
}

/** End of the statement starting at `from`: the first `;` at depth 0, or a blank line / new top-level statement. */
function statementEnd(text, from) {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === "'" || c === '"' || c === "`") { for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++; continue; }
    if (c === "/" && text[i + 1] === "/") { i = text.indexOf("\n", i); if (i < 0) return text.length; continue; }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === ";" && depth === 0) return i;
    else if (c === "\n" && depth === 0 && /^\n\s*\n|^\n(?:const|let|export|function|async|\w+\s*\.)/.test(text.slice(i, i + 40)) && !/^\n\s*\./.test(text.slice(i, i + 40))) return i;
  }
  return text.length;
}

/* ------------------------- deveco-cli bundled MCP ------------------------- */

function cliMcp(root) {
  const items = [];
  const dir = path.join(root, "packages/cli/mcp/src-server");
  for (const file of walk(dir, isSrc)) {
    const text = read(file);
    // A named inputSchema can be shared by a registration loop or a direct .add call.
    const namedParams = (name, prefix) => {
      const decl = new RegExp("\\bconst\\s+" + name + "\\s*=\\s*(z\\.object\\()").exec(text);
      if (!decl) return [];
      const end = decl.index + decl[0].length;
      return zodParams("inputSchema: " + text.slice(end - decl[1].length, matchBracket(text, end - 1) + 1), prefix);
    };
    const parameters = (def, prefix) => {
      const ref = /\binputSchema:\s*(\w+)\s*[,}]/.exec(def)?.[1];
      return ref ? namedParams(ref, prefix) : zodParams(def, prefix);
    };
    // toolRouter.add({ name: 'x', ..., inputSchema: z.object({...}) }, handler)
    for (const m of text.matchAll(/\.add\(\s*\{\s*name:\s*['"`]([A-Za-z_]+)['"`]/g)) {
      const open = text.indexOf("{", m.index);
      const def = text.slice(open, matchBracket(text, open) + 1);
      items.push(`climcp:tool:${m[1]}`, ...parameters(def, `climcp:tool:${m[1]}`));
    }
    // Array-driven registration: `for (const { name } of this.getX()) toolRouter.add({ name, ..., inputSchema: <var> })`
    // — tool names come from the returned array literal, parameters from the shared schema variable.
    for (const loop of text.matchAll(/for\s*\(\s*const\s*\{\s*name\b[^}]*\}\s*of\s*this\.(\w+)\(\)\s*\)\s*\{[\s\S]{0,300}?inputSchema:\s*(\w+)/g)) {
      // the method definition (not a call site): `private getX(): Type {` / `getX() {`
      const fn = new RegExp(`^\\s*(?:(?:private|public|protected|static|async)\\s+)*${loop[1]}\\(\\)`, "m").exec(text);
      if (!fn) continue;
      // Skip a return-type annotation (which may contain `{...}` / `<...>`) to the body's `{` at line end.
      const bodyOpen = text.slice(fn.index).search(/\{\s*\n/) + fn.index;
      const body = text.slice(bodyOpen, matchBracket(text, bodyOpen) + 1);
      const params = namedParams(loop[2], "");
      for (const f of body.matchAll(/name:\s*['"`]([A-Za-z_]+)['"`]/g)) {
        items.push(`climcp:tool:${f[1]}`, ...params.map((p) => `climcp:tool:${f[1]}${p}`));
      }
    }
    // standalone tool definitions: { name: 'check_cpp_files', ..., inputSchema: z.object(...) }
    for (const m of text.matchAll(/^\s*name:\s*['"`]([a-z_]+)['"`],\s*\n\s*description:/gm)) {
      if (items.includes(`climcp:tool:${m[1]}`)) continue;
      const open = text.lastIndexOf("{", m.index);
      const def = text.slice(open, matchBracket(text, open) + 1);
      if (!/inputSchema/.test(def)) continue;
      items.push(`climcp:tool:${m[1]}`, ...parameters(def, `climcp:tool:${m[1]}`));
    }
  }
  return items;
}
function zodParams(def, prefix) {
  const out = [];
  const zo = /inputSchema:\s*z\.object\(\s*\{/.exec(def);
  if (!zo) return out;
  const open = zo.index + zo[0].length - 1;
  const body = def.slice(open + 1, matchBracket(def, open));
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (depth === 0) {
      const km = /^(\w+):\s*z\s*\.?/.exec(body.slice(i));
      if (km && /[\s,{]/.test(body[i - 1] ?? " ")) {
        out.push(`${prefix}:param:${km[1]}`);
        const rest = body.slice(i + km[1].length + 1);
        const nextKey = /,\s*\n\s*\w+:\s*z\s*\.?/.exec(rest);
        const tail = nextKey ? rest.slice(0, nextKey.index) : rest;
        const en = /z\s*\.enum\(\s*(\[[^\]]*\])/.exec(tail);
        if (en) for (const v of strings(en[1])) out.push(`${prefix}:enum:${km[1]}=${v}`);
        i += km[0].length - 1;
      }
    }
  }
  return out;
}

/* --------------------------------- main --------------------------------- */

export function extract({ code, cli }) {
  // Every source file that defines a commander Command (commands/, arktscheck/, codelinter/, ...).
  const cmdFiles = walk(path.join(cli, "packages/cli/src"), (p) => isSrc(p) && /new Command\(|\bassembleProfilerCommand[<(]/.test(read(p)));
  const manifest = path.join(cli, "packages/cli/skills.manifest.json");
  const engine = path.join(cli, "packages/design2arkts-engine/src");
  const sharedChoices = new Map();
  for (const relative of ["design-source.ts", "run/workflow-variant.ts", "project/types.ts"]) {
    const file = path.join(engine, relative);
    if (!fs.existsSync(file)) continue;
    const source = read(file);
    for (const [, name] of source.matchAll(/\bexport const (\w+)\s*=\s*\[/g)) sharedChoices.set(name, constArray(source, name));
  }
  const workflows = path.join(cli, "packages/cli/src/resources/workflows");
  const presets = fs.existsSync(workflows) ? fs.readdirSync(workflows).filter(name => fs.existsSync(path.join(workflows, name, "workflow.yaml"))) : [];
  const items = [
    ...codeTools(code),
    ...codeContent(code),
    ...cliCommands(cmdFiles, path.join(cli, "packages/cli/src/cli.ts"), sharedChoices),
    ...presets.map(name => `cli:workflow:${name}`),
    ...cliMcp(cli),
    ...(fs.existsSync(manifest) ? JSON.parse(read(manifest)).skills.map(({ name }) => `cli:skill:${name}`) : []),
  ];
  return [...new Set(items)].sort();
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("extract.mjs")) {
  const arg = (n) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : undefined; };
  const code = arg("--code"), cli = arg("--cli");
  if (!code || !cli) { console.error("usage: extract.mjs --code <deveco-code> --cli <deveco-cli> [--json]"); process.exit(2); }
  const items = extract({ code, cli });
  if (process.argv.includes("--json")) console.log(JSON.stringify(items, null, 1));
  else { for (const i of items) console.log(i); console.error(`${items.length} items`); }
}
