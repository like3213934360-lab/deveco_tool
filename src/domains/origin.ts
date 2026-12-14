import fs from "node:fs";
import path from "node:path";
import { walk, inside } from "../core/files.js";
import { invariant } from "../core/errors.js";
import { run } from "../core/proc.js";

/** Static candidates, deliberately separate from runtime component metadata. */
export async function sourceOrigin(project: string, input: { key?: string; text?: string; file?: string; line?: number }, signal: AbortSignal) {
  invariant(input.key || input.text || input.file, "INVALID_INPUT", "origin requires key, text or file");
  const git = (args: string[]) => run({ file: "git", args: args[0] === "check-ignore" ? args : ["--literal-pathspecs", ...args], cwd: project }, { signal, allowFailure: true });
  const repository = await git(["rev-parse", "--is-inside-work-tree"]);
  const nested = repository.code === 0 && repository.stdout.trim() === "true";
  const ignored = nested ? await git(["check-ignore", "-q", "--", "."]) : undefined;
  invariant(!ignored || ignored.code === 0 || ignored.code === 1, "EVIDENCE_MISSING", "Cannot determine the project Git scope");
  // An independent project under an ignored parent is outside that repository's source inventory.
  const managed = nested && ignored?.code === 1;
  const candidates: { file: string; line: number; code: string; evidence: string }[] = [];
  if (input.file) {
    const file = inside(project, input.file), lines = fs.readFileSync(file, "utf8").split("\n"), line = input.line ?? 1;
    invariant(line <= lines.length, "INVALID_INPUT", "line is outside the file");
    candidates.push({ file: path.relative(project, file), line, code: lines[line - 1]!, evidence: "caller-location" });
  } else {
    // Git's maintained/untracked source inventory respects project-specific ignore rules.
    // Non-repository projects still exclude build products and tool-owned scratch directories.
    let files: Iterable<string>;
    if (managed) {
      const listed = await run({ file: "git", args: ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], cwd: project }, { signal });
      invariant(!listed.truncated, "EVIDENCE_MISSING", "Git source inventory was truncated; narrow the query with file and line");
      files = [...new Set(listed.stdout.split("\0").filter(Boolean))].map((file) => inside(project, file));
    } else files = walk(project, new Set(["node_modules", "oh_modules", "build", "dist", ".hvigor", ".git", ".idea", ".cache", ".scratch", ".preview", ".arkpilot"]));
    const id = input.key && new RegExp(String.raw`\.id\s*\(\s*(['"])` + input.key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + String.raw`\1\s*\)`);
    for (const file of files) {
      if (!/\.(ets|ts)$/.test(file)) continue;
      if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) continue;
      fs.readFileSync(file, "utf8").split("\n").forEach((code, i) => {
        const key = id && id.test(code);
        if (key || (input.text && [JSON.stringify(input.text), `'${input.text}'`].some((s) => code.includes(s)))) candidates.push({ file: path.relative(project, file), line: i + 1, code: code.trim().slice(0, 400), evidence: key ? "literal-id" : "literal-text" });
      });
    }
  }
  const shown = candidates.slice(0, 30);
  const metadata = new Map<string, { tracked: boolean; ranges?: { start: number; count: number }[]; commits: Map<number, string> }>();
  if (managed) for (const file of new Set(shown.map(c => c.file))) {
    const tracked = await git(["ls-files", "--error-unmatch", "--", file]);
    invariant(tracked.code === 0 || tracked.code === 1, "EVIDENCE_MISSING", "Cannot determine whether source is tracked", { file });
    const commits = new Map<number, string>();
    if (tracked.code !== 0) { metadata.set(file, { tracked: false, commits }); continue; }
    const lines = shown.filter(c => c.file === file).flatMap(c => ["-L", c.line + "," + c.line]);
    const blame = await git(["blame", "--line-porcelain", ...lines, "--", file]);
    if (blame.code === 0 && !blame.truncated) for (const match of blame.stdout.matchAll(/^([0-9a-f]{40,64}) \d+ (\d+)\b/gm))
      commits.set(Number(match[2]), match[1]!);
    const diff = await git(["diff", "--unified=0", "HEAD", "--", file]);
    const ranges = diff.code === 0 && !diff.truncated ? [...diff.stdout.matchAll(/^@@ .*? \+(\d+)(?:,(\d+))? @@/gm)]
      .map(m => ({ start: Number(m[1]), count: Number(m[2] ?? 1) })) : undefined;
    metadata.set(file, { tracked: true, ranges, commits });
  }
  const locations = shown.map(c => {
    const info = metadata.get(c.file);
    const changed = !info ? null : !info.tracked || (info.ranges?.some(r => c.line >= r.start && c.line < r.start + r.count) ?? null);
    return { ...c, changed, commit: info?.commits.get(c.line) ?? null, git_available: managed, tracked: info?.tracked ?? null };
  });
  return { mapping: "static-candidates", runtime_identity_verified: false, total: candidates.length, locations, more: Math.max(0, candidates.length - locations.length) };
}
