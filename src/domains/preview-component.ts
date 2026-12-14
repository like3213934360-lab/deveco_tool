import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { invariant, ToolError } from "../core/errors.js";
import { inside, isFile, readJson5 } from "../core/files.js";
import { parseArkSource } from "./hotpath.js";
import { externalModuleRoots, inspectProject, type Module, type Project } from "./project.js";

export interface PreviewComponent { source: string; name: string }
type Data = Record<string, unknown>;
export type DataCommand = { isInputMethod: boolean; keyCode: number; keyAction: number; pressedCodes: number[]; keyString: string };

function componentSource(mod: Module, { source, name }: PreviewComponent) {
  const file = inside(path.join(mod.root, "src/main/ets"), source + ".ets");
  invariant(isFile(file), "INVALID_INPUT", "Preview component source not found", { source });
  const text = fs.readFileSync(file, "utf8");
  const { ark, tree } = parseArkSource(file, text);
  invariant(!tree.parseDiagnostics.length, "BUILD_FAILED", "Cannot parse ArkTS preview source", { source });
  const structs = tree.statements.filter(ark.isStructDeclaration);
  const decorated = (s: (typeof structs)[number], id: string) => ark.getDecorators(s)?.some(d => {
    const expr = ark.isCallExpression(d.expression) ? d.expression.expression : d.expression;
    return ark.isIdentifier(expr) && expr.text === id;
  });
  const matches = structs.filter(s => s.name?.text === name && decorated(s, "Preview"));
  const target = matches[0];
  invariant(target && matches.length === 1, "INVALID_INPUT", "Select one @Preview component by name", { source, name });
  invariant(!structs.some(s => decorated(s, "Entry")),
    "INVALID_INPUT", "Use page for @Entry or put the @Preview container in a standalone file");
  const acceptsData = target.members.some(m => ark.isPropertyDeclaration(m) && m.name.getText() === "previewData" && m.type?.kind === ark.SyntaxKind.StringKeyword);
  return { file, acceptsData };
}

function sample(acceptsData: boolean, data?: Data) {
  invariant(data === undefined || acceptsData, "INVALID_INPUT", "Temporary data requires a previewData: string field on the selected @Preview container");
  if (!acceptsData) return;
  const bytes = Buffer.from(data === undefined ? "-" : JSON.stringify(data));
  invariant(bytes.length <= 16384, "INVALID_INPUT", "Preview data exceeds 16 KiB of UTF-8 JSON");
  return bytes;
}

function command(acceptsData: boolean, data?: Data): DataCommand | undefined {
  const bytes = sample(acceptsData, data);
  if (!bytes) return;
  // Send only at runtime on the private control pipe. The SDK echoes commands on stdout.
  return { isInputMethod: false, keyCode: 2017, keyAction: 2, pressedCodes: [2017], keyString: bytes.toString("hex").replace(/../g, "%$&") };
}

export function validateComponent(mod: Module, component: PreviewComponent, items: { data?: Data }[]) {
  const { acceptsData } = componentSource(mod, component);
  for (const item of items) sample(acceptsData, item.data);
}

// The temporary entry never instantiates a data-bound component before its own sample arrives.
// The '-' control value selects the project's initializer, distinct from an explicit empty object.
function wrapper(name: string, acceptsData: boolean) {
  const content = acceptsData ? `if (this.fixture === '') {
        Text('Loading preview').focusable(true).defaultFocus(true)
          .onKeyEvent((event: KeyEvent) => {
            this.fixture = decodeURIComponent(event.keyText)
            console.info('MCP_PREVIEW_DATA_READY')
            return true
          })
      } else if (this.fixture === '-') {
        ${name}()
      } else {
        ${name}({ previewData: this.fixture })
      }` : `${name}()`;
  return `
@Entry
@Component
struct McpPreviewContainer {
  ${acceptsData ? "@State fixture: string = ''" : ""}
  build() {
    Column() {
      ${content}
    }
  }
}
`;
}

export async function withPreviewComponent<T>(project: Project, mod: Module, component: PreviewComponent, signal: AbortSignal,
  work: (project: Project, mod: Module, page: string, dataCommand: (data?: Data) => DataCommand | undefined) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  invariant(!externalModuleRoots(project).length, "PROJECT_INVALID", "Component preview requires a self-contained project");
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "deveco-preview-"));
  try {
    const skip = new Set([".git", ".idea", ".cache", ".hvigor", ".preview", ".cxx", ".scratch", ".arkpilot", "build"]);
    const roots = new Set([project.root, ...project.modules.map(m => m.root)]);
    await fs.promises.cp(project.root, root, {
      recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE,
      filter(src, dest) {
        signal.throwIfAborted();
        if (roots.has(path.dirname(src)) && skip.has(path.basename(src))) return false;
        if (fs.lstatSync(src).isSymbolicLink()) {
          const link = fs.readlinkSync(src);
          invariant(!path.isAbsolute(link), "PROJECT_INVALID", "Absolute links cannot be isolated for preview");
          inside(root, path.relative(root, path.resolve(path.dirname(dest), link)));
        }
        return true;
      },
    });
    signal.throwIfAborted();
    const copy = inspectProject(root, project.product, { [mod.name]: mod.target });
    const selected = copy.modules.find(m => m.name === mod.name);
    invariant(selected && !externalModuleRoots(copy).length, "PROJECT_INVALID", "Preview module must be inside the temporary project");
    const { file, acceptsData } = componentSource(selected, component);
    const main = path.join(selected.root, "src/main");
    const { module } = readJson5(path.join(main, "module.json5")) as { module?: { pages?: string } };
    const profile = /^\$profile:([\w-]+)$/.exec(module?.pages ?? "")?.[1];
    invariant(profile, "PROJECT_INVALID", "Component preview requires a Stage pages profile");
    const route = path.join(main, "resources/base/profile", profile + ".json");
    invariant(fs.realpathSync(route) === route && fs.realpathSync(file) === file, "PROJECT_INVALID",
      "Preview source and pages profile must be regular files in the temporary project");
    const pages = readJson5(route);
    invariant(Array.isArray(pages.src) && !pages.src.includes(component.source), "PROJECT_INVALID", "Component must be independent of registered pages");
    pages.src.push(component.source);
    fs.writeFileSync(route, JSON.stringify(pages));
    fs.appendFileSync(file, wrapper(component.name, acceptsData));
    return await work(copy, selected, component.source, data => command(acceptsData, data));
  } finally {
    try { await fs.promises.rm(root, { recursive: true }); }
    catch (error) { throw new ToolError("PREVIEW_CLEANUP_FAILED", "Could not remove the temporary component project", { root, error: String(error) }); }
  }
}
