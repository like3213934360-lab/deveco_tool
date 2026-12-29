// The alignment gate is only trustworthy if extraction is exhaustive: pin every construct it must see.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { extract } from "../../tools/upstream/extract.mjs";
import { verifyToolTarget } from "../../tools/upstream/target.mjs";
import { workspace } from "../support/workspace.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const fixtures = path.join(root, "test/fixtures/upstream");

test("extracts every commander / zod / effect-schema construct from upstream-shaped sources", () => {
  const items = new Set(extract({ code: path.join(fixtures, "code"), cli: path.join(fixtures, "cli") }));
  const expected = [
    // commander: addCommand of a sibling variable, factory option with choices, flag options
    "cli:cmd:emulator image download", "cli:cmd:emulator image download:opt:--device-type",
    "cli:cmd:emulator image download:choice:--device-type=tablet", "cli:cmd:emulator image download:opt:--force",
    // addOption(new Option) + addArgument(new Argument().choices)
    "cli:cmd:emulator rotate:opt:--target", "cli:cmd:emulator rotate:arg:direction", "cli:cmd:emulator rotate:choice:direction=right",
    // args in .command('x [names...]'), spread option constants, choices from a const array
    "cli:cmd:emulator start:arg:names", "cli:cmd:emulator start:opt:--device", "cli:cmd:emulator start:choice:--mode=slow",
    // `const x = parent.command('y')` alias, then `x.command('z')`
    "cli:cmd:emulator team list", "cli:cmd:emulator team list:opt:--all",
    "cli:cmd:emulator team list:choice:--source=others-html", "cli:cmd:emulator team list:choice:--source=figma",
    "cli:workflow:quick-verify",
    // exported command added by name + inline addCommand(new Command(...))
    "cli:cmd:ui tap:opt:--id", "cli:cmd:ui tap:arg:x", "cli:cmd:ui shot:opt:--display",
    "cli:cmd:ui wake", "cli:cmd:ui wake:opt:--device", "cli:cmd:ui timezone:arg:timezone",
    // Nested default import, factory registration, loop names, conditional options and chained subcommands.
    "cli:cmd:debug attach:opt:--pid", "cli:cmd:skills read", "cli:cmd:skills export:opt:--out", "cli:cmd:skills host list:opt:--long",
    "cli:cmd:device playback play:opt:--device", "cli:cmd:device playback pause:opt:--device",
    // bundled MCP server: array-driven registration sharing a schema variable, multi-line zod enum
    "climcp:tool:hover:param:line", "climcp:tool:definition:param:file",
    "climcp:tool:restart:enum:target=cpp", "climcp:tool:restart:param:force",
    // deveco-code: identifier tool id, Literals from a const array and inline array, multi-line fields
    "code:tool:demo_tool", "code:tool:demo_tool:enum:operation=incomingCalls", "code:tool:demo_tool:enum:mode=b",
    "code:tool:demo_tool:param:filePath",
    "code:skill:demo-skill",
    "code:skill:shared-cli-skill", "cli:skill:shared-cli-skill",
    "code:command:analyze",
    "code:skill:hmos-design-to-arkts:mode:reacquire", "code:skill:hmos-design-to-arkts:source:lanhu",
    "code:skill:hmos-design-to-arkts:capability:hmos-d2a-react-to-arkui",
  ];
  for (const e of expected) assert.ok(items.has(e), `missing ${e}`);
  // No enum values leak across parameters.
  assert.ok(!items.has("code:tool:demo_tool:enum:filePath=a"));
  assert.ok(!items.has("climcp:tool:restart:enum:force=all"));
  assert.ok(!items.has("cli:cmd:ui wake:arg:timezone"));
  assert.ok(!items.has("cli:cmd:skills read:opt:--out"));
  assert.ok(!items.has("cli:cmd:skills list"));
  assert.ok([...items].every(item => !item.includes("not-a-registration")));
  assert.ok(!items.has("code:command:unused-default"));
});

test("changing either upstream checkout changes only the capabilities introduced by that revision", (t) => {
  const updated = workspace("upstream-revisions");
  t.after(updated.remove);
  fs.cpSync(fixtures, updated.directory, { recursive: true });
  const codeFile = path.join(updated.directory, "code/packages/opencode/src/tool/demo.ts");
  const cliFile = path.join(updated.directory, "cli/packages/cli/src/commands/device.ts");
  fs.writeFileSync(codeFile, fs.readFileSync(codeFile, "utf8").replace('"incomingCalls"', '"incomingCalls", "outgoingCalls"'));
  fs.appendFileSync(cliFile, `
export const callbackOnly = new Command('callback-only');
playbackCommand.command('rewind').option('--device <target>').action(() => {
  const label = () => ')';
playbackCommand.command('not-a-registration').option('--ignored');
  return [label].map(fn => fn());
}).option('--speed <scale>');
`);
  fs.appendFileSync(path.join(updated.directory, "cli/packages/cli/src/cli.ts"), `
import { callbackOnly } from './commands/device.js';
program.action(() => program.addCommand(callbackOnly));
`);
  const baseline = extract({ code: path.join(fixtures, "code"), cli: path.join(fixtures, "cli") });
  for (const code of [fixtures, updated.directory]) {
    for (const cli of [fixtures, updated.directory]) {
      const expected = [...baseline];
      if (code === updated.directory) expected.push("code:tool:demo_tool:enum:operation=outgoingCalls");
      if (cli === updated.directory) expected.push("cli:cmd:device playback rewind", "cli:cmd:device playback rewind:opt:--device", "cli:cmd:device playback rewind:opt:--speed");
      assert.deepEqual(extract({ code: path.join(code, "code"), cli: path.join(cli, "cli") }), expected.sort());
    }
  }
});

test("registered CLI tables include platform branches and factories, excluding unused or callback-only commands", t => {
  const work = workspace("upstream-tables");
  t.after(work.remove);
  const cli = work.directory, src = path.join(cli, "packages/cli/src");
  fs.mkdirSync(src, { recursive: true });
  const entry = path.join(src, "cli.ts");
  fs.writeFileSync(entry, `
import ui from './ui.js';
import { createSkills, unused } from './commands.js';
const registered: ReadonlyArray<[string, Command]> = [
  ['ui', ui], ['skills', createSkills(new Adapter())],
];
const ignored = [['unused', unused]];
for (const [path, command] of registered) {
  if (supported(path)) program.addCommand(command);
}
program.action(() => program.addCommand(unused));
`);
  fs.writeFileSync(path.join(src, "commands.ts"), `
export const click = new Command('click');
export const scroll = new Command('scroll');
export const unused = new Command('unused');
export function createSkills(source) {
  const skills = new Command('skills');
  return skills;
}
`);
  fs.writeFileSync(path.join(src, "ui.ts"), `
import { click, scroll } from './commands.js';
const ui = new Command('ui');
ui.addCommand(click);
if (isPC()) {
  ui.addCommand(scroll);
  for (const command of [click, scroll]) command.option('--bundle <id>');
}
export default ui;
`);
  assert.deepEqual(extract({ code: cli, cli }), [
    "cli:cmd:skills", "cli:cmd:ui", "cli:cmd:ui click", "cli:cmd:ui click:opt:--bundle",
    "cli:cmd:ui scroll", "cli:cmd:ui scroll:opt:--bundle",
  ]);
  fs.writeFileSync(entry, fs.readFileSync(entry, "utf8").replace("['ui', ui]", "['ui', unknown]"));
  assert.throws(() => extract({ code: cli, cli }), /Unresolved CLI root: unknown/);
});

test("profiler dispatch follows telemetry handlers and resolves catalog parameters and shared help options", t => {
  const work = workspace("upstream-profiler");
  t.after(work.remove);
  const cli = work.directory, src = path.join(cli, "packages/cli/src");
  const catalog = path.join(src, "profiler/introspect/catalog.ts");
  fs.mkdirSync(path.dirname(catalog), { recursive: true });
  fs.writeFileSync(path.join(src, "cli.ts"), "import profiler from './profiler.js';\nprogram.addCommand(profiler);");
  fs.writeFileSync(path.join(src, "profiler.ts"), `
import stats from './stats.js';
function dispatch(args) {
  return withLocalProfilerTelemetry({}, async () => { await stats.parseAsync(args); })();
}
const profiler = new Command('profiler').action(args => dispatch(args));
export default profiler;
`);
  fs.writeFileSync(path.join(src, "stats.ts"), `
const help = { argument: { flags: '[extra...]' }, extraOptions: [{ flags: '--no-cache', hidden: true }] };
const stats = assembleProfilerCommand<Options>('cache stats', { ...help, action: () => {} });
export default stats;
`);
  fs.writeFileSync(catalog, `
const params = [{ name: 'format' }];
const NATIVE_COMMAND_CATALOG = [{ domain: 'cache', commands: [{ name: 'stats', params: params }] }];
`);
  assert.deepEqual(extract({ code: cli, cli }), [
    "cli:cmd:profiler", "cli:cmd:profiler stats", "cli:cmd:profiler stats:arg:extra",
    "cli:cmd:profiler stats:opt:--format", "cli:cmd:profiler stats:opt:--no-cache",
  ]);
  fs.writeFileSync(catalog, "const NATIVE_COMMAND_CATALOG = [];");
  assert.throws(() => extract({ code: cli, cli }), /Unresolved profiler registration: stats/);
});

test("nested target fields and enum values must survive in the advertised schema", () => {
  for (const referenced of [false, true]) {
    const kind = { enum: ["trace", "jsleak"] };
    const memory = { properties: { kind, inputs: { type: "array" } } };
    const defs = { "memory/input schema": memory, kind };
    const schema = { $defs: defs, properties: { action: { enum: ["memory"] }, memory } };
    if (referenced) {
      schema.properties.memory = { $ref: "#/$defs/memory~1input%20schema" };
      memory.properties.kind = { $ref: "#/$defs/kind" };
    }
    const tools = new Map([["device", schema]]);
    const check = () => verifyToolTarget("device action=memory memory.kind=trace memory.inputs", tools);
    assert.deepEqual(check(), []);
    kind.enum.shift();
    assert.deepEqual(check(), ["device.memory.kind lacks value trace"]);
    delete kind.enum;
    assert.deepEqual(check(), ["device.memory.kind lacks value trace"]);
    kind.const = "trace";
    assert.deepEqual(check(), []);
    delete memory.properties.inputs;
    assert.deepEqual(check(), ["device.memory.inputs missing"]);
  }
  for (const ref of ["#/$defs/missing", "#/properties/memory", "#/broken%", "https://example.invalid/schema"]) {
    const tools = new Map([["device", { properties: { memory: { $ref: ref } } }]]);
    assert.deepEqual(verifyToolTarget("device memory.kind=trace", tools), ["device.memory.kind missing"]);
  }
});

test("every decision rule and item is well-formed", () => {
  const file = path.join(root, "tools/upstream/decisions.json");
  const source = fs.readFileSync(file, "utf8");
  const d = JSON.parse(source);
  function checkUniqueKeys(node) {
    if (ts.isObjectLiteralExpression(node)) {
      const keys = new Set();
      for (const property of node.properties) {
        const key = property.name.text;
        assert.ok(!keys.has(key), `duplicate decision key: ${key}`);
        keys.add(key);
      }
    }
    ts.forEachChild(node, checkUniqueKeys);
  }
  checkUniqueKeys(ts.parseJsonText(file, source));
  for (const [id, x] of [...Object.entries(d.items), ...d.rules.map((r) => [r.match, r])]) {
    assert.ok(["full", "host", "skip"].includes(x.status), `${id}: bad status`);
    if (x.status === "full") assert.ok(x.to, `${id}: full needs a target`);
    else assert.ok(x.reason, `${id}: ${x.status} needs a reason`);
  }
});

test("collects captured task names, reachable CLI dispatch and named MCP schemas without invoking callbacks", (t) => {
  const work = workspace("upstream-routes");
  t.after(work.remove);
  const cli = work.directory, src = path.join(cli, "packages/cli/src"), mcp = path.join(cli, "packages/cli/mcp/src-server");
  fs.mkdirSync(src, { recursive: true });
  fs.mkdirSync(mcp, { recursive: true });
  fs.writeFileSync(path.join(src, "cli.ts"), [
    "import parent from './parent.js';",
    "program.addCommand(parent);",
  ].join("\n"));
  fs.writeFileSync(path.join(src, "parent.ts"), [
    "import receiver, { other } from './receiver.js';",
    "import unused from './unused.js';",
    "function register(name: string) { parent.command(name).arguments('[args...]'); }",
    "function invoke(args) { return receiver.parseAsync(args, {from:'user'}); }",
    "function dispatch(args) { if (args.length) return invoke(args); }",
    "function unreachable(args) { return unused.parseAsync(args); }",
    "const parent = new Command('verify').action(async () => {",
    "  parent.command('not-a-registration');",
    "  await dispatch([]);",
    "});",
    "register('test');",
    "register('onDeviceTest');",
    "export default parent;",
  ].join("\n"));
  for (const name of ["receiver", "unused"]) {
    fs.writeFileSync(path.join(src, name + ".ts"), "const route = new Command('" + name + "').argument('[bundle]').option('--template <id>');\nexport default route;");
  }
  fs.writeFileSync(path.join(mcp, "tools.ts"), [
    "const mapArgsSchema = z.object({ target: z.string(), max: z.number() });",
    "const queryArgsSchema = z.object({ includeCode: z.boolean().optional() });",
    "router.add({ name: 'codebaseMap', inputSchema: mapArgsSchema }, handler);",
    "router.add({ name: 'codebaseQuery', inputSchema: queryArgsSchema }, handler);",
  ].join("\n"));
  const keys = extract({ code: cli, cli });
  assert.deepEqual(keys, [
    "cli:cmd:verify", "cli:cmd:verify onDeviceTest", "cli:cmd:verify onDeviceTest:arg:args",
    "cli:cmd:verify receiver", "cli:cmd:verify receiver:arg:bundle", "cli:cmd:verify receiver:opt:--template",
    "cli:cmd:verify test", "cli:cmd:verify test:arg:args", "climcp:tool:codebaseMap",
    "climcp:tool:codebaseMap:param:max", "climcp:tool:codebaseMap:param:target",
    "climcp:tool:codebaseQuery", "climcp:tool:codebaseQuery:param:includeCode",
  ]);
});
