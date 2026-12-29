import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import JSON5 from "json5";
import { invariant, ToolError } from "./errors.js";

export function readJson5(file: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON5.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new ToolError("PROJECT_INVALID", `Cannot parse ${file}: ${(error as Error).message}`);
  }
  invariant(value && typeof value === "object" && !Array.isArray(value), "PROJECT_INVALID", `${file} must contain an object`);
  return value as Record<string, unknown>;
}

/** Find the end of one JSON object, including when it spans chunks or is embedded in a larger file. */
export class JsonObjectBoundary {
  private depth = 0;
  private quoted = false;
  private escaped = false;

  /** Exclusive offset within this chunk, or -1 while the object is incomplete. */
  scan(chunk: string, start = 0) {
    for (let i = start; i < chunk.length; i++) {
      const c = chunk[i];
      if (this.escaped) this.escaped = false;
      else if (this.quoted && c === "\\") this.escaped = true;
      else if (c === '"') this.quoted = !this.quoted;
      else if (!this.quoted && c === "{") this.depth++;
      else if (!this.quoted && c === "}" && --this.depth === 0) return i + 1;
    }
    return -1;
  }
}

function fileRevision(file: string) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

/** Write via a sibling temp file so readers never observe partial content.
 * A storage guard, if provided, holds its lock only during each synchronous promotion. */
export async function atomicWrite(file: string, data: string | Buffer, options: {
  mode?: number; signal?: AbortSignal; createOnly?: boolean; guard?: (promote: () => void) => Promise<void>;
} = {}) {
  const { mode, signal, guard } = options;
  signal?.throwIfAborted();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const fd = fs.openSync(temp, "wx", mode);
  let staged: string | undefined;
  try {
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (process.platform !== "win32" && !guard && !options.createOnly) return fs.renameSync(temp, file);
    // Only a sharing violation on the same pending rename may wait. Never retry
    // a write, a guard failure, or an operation that may already have committed.
    staged = fileRevision(temp);
    const original = fileRevision(file);
    for (let attempt = 0; ; attempt++) {
      let busy = false;
      const promote = () => {
        signal?.throwIfAborted();
        invariant(staged && fileRevision(temp) === staged && fileRevision(file) === original,
          "CONFLICT", "A file changed while waiting for replacement", { file });
        if (options.createOnly) {
          // link is atomic and fails if the destination already exists, even on a concurrent create.
          fs.linkSync(temp, file);
          fs.unlinkSync(temp);
          return;
        }
        try { fs.renameSync(temp, file); }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (process.platform !== "win32" || attempt === 10 || !["EBUSY", "EPERM", "EACCES"].includes(code ?? "") ||
              fileRevision(temp) !== staged || fileRevision(file) !== original) throw error;
          busy = true;
        }
      };
      if (guard) await guard(promote);
      else promote();
      if (!busy) return;
      await delay((attempt + 1) * 10, undefined, { signal });
    }
  } catch (error) {
    if (!staged || fileRevision(temp) === staged) fs.rmSync(temp, { force: true });
    throw error;
  }
}

export function sha256(data: string | Buffer) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** HDC can report a transfer failure with exit code zero. */
export function fileTransferCompleted(result: { code: number | null; stdout: string; stderr: string; truncated?: boolean }) {
  return result.code === 0 && !result.truncated && /FileTransfer finish\b/i.test(result.stdout)
    && !/\[Fail\]|\bfailed\b|\berror\b|permission denied/i.test(result.stdout + result.stderr);
}

export async function fileSha256(file: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export function fileSnapshot(file: string, limit: number) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  invariant(stat.isFile() && stat.size <= limit && fs.realpathSync(file) === file, "INVALID_INPUT", "Expected a bounded regular file with no symbolic path", { file, max_bytes: limit });
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    invariant(opened.isFile() && opened.dev === stat.dev && opened.ino === stat.ino && opened.size === stat.size,
      "CONFLICT", "File changed before reading", { file });
    const bytes = Buffer.alloc(opened.size);
    const read = fs.readSync(fd, bytes, 0, bytes.length, 0), after = fs.lstatSync(file, { throwIfNoEntry: false });
    invariant(read === bytes.length && after?.isFile() && after.dev === opened.dev && after.ino === opened.ino &&
      after.size === opened.size && after.mtimeMs === opened.mtimeMs && after.ctimeMs === opened.ctimeMs,
      "CONFLICT", "File changed while reading", { file });
    return { bytes, mode: opened.mode & 0o777 };
  } finally { fs.closeSync(fd); }
}

/** Resolve `relative` inside `root`, rejecting traversal. */
export function inside(root: string, relative: string): string {
  const target = path.resolve(root, relative);
  const rel = path.relative(root, target);
  invariant(rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)), "INVALID_INPUT", `Path escapes ${root}: ${relative}`);
  return target;
}

export function* walk(dir: string, skip = new Set(["node_modules", "oh_modules", "build", ".hvigor", ".git", ".idea"]), excludedDirs?: ReadonlySet<string>): Generator<string> {
  if (excludedDirs?.has(dir) || !fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full, skip, excludedDirs);
    else if (entry.isFile()) yield full;
  }
}

/** Both compiler diagnostics and LSP locations use one-based source lines here. */
export function sourceLines(file: string, line: number, context = 3) {
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); }
  catch (error) {
    // A source map can refer to a file outside the local checkout.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const start = Math.max(0, line - 1 - context);
  return text.split(/\r?\n/).slice(start, line + context).map((text, i) => ({ number: start + i + 1, text }));
}

export function isFile(file: string) {
  return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
}

/** Keep head and tail of long text so early errors and final summaries both survive. */
export function clip(text: string, max = 4000): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.4);
  return `${text.slice(0, head)}\n…[${text.length - max} chars omitted]…\n${text.slice(text.length - (max - head))}`;
}
