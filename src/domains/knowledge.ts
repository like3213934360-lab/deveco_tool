import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createRequire } from "node:module";
import { crc32 } from "node:zlib";
import type { DatabaseSync } from "node:sqlite";
import { config, packageRoot, stateDir } from "../core/config.js";
import { invariant, ToolError } from "../core/errors.js";
import { run } from "../core/proc.js";
import { atomicWrite, fileSha256 } from "../core/files.js";
import { knowledgeVersion, readKnowledgePointer, storageGuard, pinStorage, temporaryStorage, removeStorage, collectStorage, reportCleanup, requestStorageCleanup } from "../core/storage.js";
import { scheduleCleanup } from "../core/artifacts.js";

/*
 * Knowledge pack layout (directory):
 *   manifest.json  { schema: 1, version, sdk_api_range, sources, created_at, docs_sha256 }
 *   index.db       FTS5: documents / segments / segments_fts (+ kind column), vocab table
 *   docs.zip       original markdown documents
 *
 * Resolution order: <state>/kb/current.json -> bundled package (optionalDependency) -> none.
 * Updates download a tarball, verify sha512 integrity, extract to a temp dir,
 * validate the manifest schema and switch current.json atomically.
 */

export const KB_SCHEMA = 1;
export interface Manifest {
  schema: number;
  version: string;
  sdk_api_range?: [number, number];
  sources: Record<string, unknown>;
  created_at: string;
  docs_sha256?: string;
  counts?: Record<string, number>;
}

export const catalogs = ["harmonyos-guides", "harmonyos-references", "best-practices", "harmonyos-faqs", "harmonyos-releases", "harmonyos-roadmap", "rules", "errors", "runtime", "skills"] as const;
type Catalog = (typeof catalogs)[number];

function kbRoot() {
  const dir = path.join(stateDir(), "kb");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readManifest(dir: string): Manifest {
  const message = `Incomplete or invalid schema ${KB_SCHEMA} knowledge pack at ${dir} (manifest.json + index.db + docs.zip required)`;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) as Manifest;
    invariant(manifest?.schema === KB_SCHEMA && knowledgeVersion(manifest.version) && typeof manifest.created_at === "string"
      && record(manifest.sources) && fs.statSync(path.join(dir, "index.db")).isFile() && fs.statSync(path.join(dir, "docs.zip")).isFile(),
      "INVALID_INPUT", message);
    return manifest;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") throw new ToolError("INVALID_INPUT", message);
    throw error;
  }
}

/** Validate usable content before publishing a pointer; a readable manifest is not a pack receipt. */
export async function validatePack(dir: string, manifest: Manifest, signal?: AbortSignal) {
  if (manifest.docs_sha256 !== undefined)
    invariant(/^[a-f0-9]{64}$/.test(manifest.docs_sha256) && await fileSha256(path.join(dir, "docs.zip")) === manifest.docs_sha256,
      "INTEGRITY_FAILED", "Knowledge docs archive does not match its manifest hash");
  const { DatabaseSync } = await import("node:sqlite");
  const index = new DatabaseSync(path.join(dir, "index.db"));
  try {
    invariant((index.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check === "ok", "INVALID_INPUT", "Knowledge index is corrupt");
    index.prepare("SELECT id,document_id,catalog_id,doc_title FROM documents LIMIT 0").all();
    index.prepare("SELECT id,doc_id,section_title,lead_text,search_text,excerpt_truncated FROM segments LIMIT 0").all();
    index.prepare("SELECT rowid,search_text FROM segments_fts LIMIT 0").all();
    index.prepare("SELECT term FROM vocab LIMIT 0").all();
    invariant((index.prepare("PRAGMA table_list('segments_fts')").get() as { type?: string } | undefined)?.type === "virtual",
      "INVALID_INPUT", "Knowledge full-text index must be an FTS5 virtual table");
    // FTS5 checks its shadow index and, with rank=1, its external content. This command needs a
    // writable connection even though it changes no content; always roll back its transaction.
    index.exec("BEGIN");
    try { index.exec("INSERT INTO segments_fts(segments_fts,rank) VALUES('integrity-check',1)"); }
    finally { index.exec("ROLLBACK"); }
    index.exec("CREATE VIRTUAL TABLE temp.validation_terms USING fts5vocab(main, 'segments_fts', 'row')");
    const term = (index.prepare("SELECT term FROM temp.validation_terms LIMIT 1").get() as { term: string } | undefined)?.term;
    const probe = index.prepare(`SELECT snippet(segments_fts,0,'[',']','…',24) AS snippet, bm25(segments_fts) AS score
      FROM segments_fts JOIN segments s ON s.id=segments_fts.rowid JOIN documents d ON d.id=s.doc_id
      WHERE segments_fts MATCH ? ORDER BY score LIMIT 1`).get(`"${(term ?? "devecomcpvalidation").replaceAll('"', '""')}"`) as { snippet: string; score: number } | undefined;
    invariant(!term || probe && typeof probe.snippet === "string" && Number.isFinite(probe.score), "INVALID_INPUT", "Knowledge full-text search is unusable");
    const archive = await openZipIndex(path.join(dir, "docs.zip"));
    try {
      for (const row of index.prepare("SELECT document_id FROM documents").iterate() as Iterable<{ document_id: string }>) {
        signal?.throwIfAborted();
        const entry = archive.entries.get(`${row.document_id}.md`);
        invariant(entry, "INVALID_INPUT", `Knowledge document missing from archive: ${row.document_id}`);
        const stream = await archive.zip.openReadStreamPromise(entry);
        let checksum = 0, bytes = 0;
        const abort = () => stream.destroy(signal!.reason);
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
        try {
          for await (const chunk of stream) { checksum = crc32(chunk, checksum); bytes += chunk.length; }
          invariant(bytes === entry.uncompressedSize && checksum === entry.crc32, "INTEGRITY_FAILED", `Knowledge document is corrupt: ${row.document_id}`);
        } finally { signal?.removeEventListener("abort", abort); stream.destroy(); }
      }
    } finally { await closeZip(archive.zip); }
  } finally { index.close(); }
}

function bundledDir(): string | undefined {
  const name = config().kb_package;
  try {
    const require = createRequire(path.join(packageRoot, "package.json"));
    return path.dirname(require.resolve(`${name}/package.json`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") throw error;
    return undefined;
  }
}

export function activePack(): { dir: string; manifest: Manifest; origin: "updated" | "bundled" } | undefined {
  const root = kbRoot(), current = readKnowledgePointer(root);
  const dir = current ? path.join(root, current.directory) : bundledDir();
  if (!dir) return;
  const manifest = readManifest(dir);
  invariant(!current || current.version === manifest.version, "INVALID_INPUT", "Knowledge pointer and installed manifest versions differ");
  return { dir, manifest, origin: current ? "updated" : "bundled" };
}

/* --------------------------------- search --------------------------------- */

interface KnowledgeHandle {
  dir: string;
  pack: NonNullable<ReturnType<typeof activePack>>;
  db: DatabaseSync;
  vocab?: Set<string>;
  zip?: Promise<ZipIndex>;
  users: number;
  retired: boolean;
  release: () => Promise<void>;
}
let opened: KnowledgeHandle | undefined;

async function withKnowledge<T>(fn: (handle: KnowledgeHandle) => Promise<T>): Promise<T> {
  let handle: KnowledgeHandle;
  let retired: KnowledgeHandle | undefined;
  if (opened && activePack()?.dir === opened.dir) {
    handle = opened;
    handle.users++;
  } else {
    const { DatabaseSync } = await import("node:sqlite");
    let replacement: KnowledgeHandle | undefined, acquired: KnowledgeHandle | undefined;
    try {
      handle = await storageGuard((db) => {
        const pack = activePack();
        invariant(pack, "KB_MISSING", "No knowledge pack is installed", undefined, "Run knowledge action=update to download one");
        if (opened?.dir !== pack.dir) {
          const release = pinStorage(db, pack.dir);
          const index = new DatabaseSync(path.join(pack.dir, "index.db"), { readOnly: true });
          retired = opened;
          replacement = { dir: pack.dir, pack, db: index, users: 0, retired: false, release };
          opened = replacement;
        }
        acquired = opened;
        opened.users++;
        return opened;
      });
    } catch (error) {
      if (acquired) acquired.users--;
      if (replacement) { opened = retired; replacement.db.close(); }
      throw error;
    }
    if (retired) retired.retired = true;
  }
  try {
    // Retire outside the state transaction. Suspended readers finish against their original pack.
    if (retired && !retired.users) await disposeKnowledge(retired);
    return await fn(handle);
  } finally { if (--handle.users === 0 && handle.retired) await disposeKnowledge(handle); }
}

async function disposeKnowledge(handle: KnowledgeHandle) {
  handle.db.close();
  if (handle.zip) await handle.zip.then(({ zip }) => closeZip(zip), () => {}); // A failed open was already reported to its reader.
  await handle.release();
  scheduleCleanup(1000);
}
export async function closeKnowledge() {
  const old = opened; opened = undefined;
  if (old) { old.retired = true; if (!old.users) await disposeKnowledge(old); }
}

/**
 * Query tokenization without a runtime segmenter: the index was built with jieba,
 * so Chinese runs are split by forward maximum matching against the index vocabulary.
 */
function vocabulary(database: DatabaseSync, holder: { vocab?: Set<string> }) {
  if (holder.vocab) return holder.vocab;
  const rows = database.prepare("SELECT term FROM vocab").all() as { term: string }[];
  holder.vocab = new Set(rows.map((r) => r.term));
  return holder.vocab;
}

/** Question words and particles that carry no search signal (upstream uses a similar stopword list). */
const stopwords = new Set(["如何", "怎么", "怎样", "什么", "为什么", "哪些", "是否", "可以", "能否", "和", "与", "及", "或", "的", "了", "吗", "呢", "在", "中", "使用", "进行", "实现", "区别", "问题", "方法", "一个", "请问", "有没有",
  "how", "to", "the", "a", "an", "of", "in", "and", "or", "is", "what", "why", "use", "using", "with"]);

export function tokenize(query: string, vocab: Set<string>): string[] {
  return tokenizeRaw(query, vocab).filter((t) => !stopwords.has(t));
}

function tokenizeRaw(query: string, vocab: Set<string>): string[] {
  const tokens: string[] = [];
  for (const part of query.split(/[\s,，。；;:：、()（）"“”'‘’!?！？]+/).filter(Boolean)) {
    if (/^[\x00-\x7f]+$/.test(part)) {
      for (const t of part.split(/[^A-Za-z0-9_@$.]+/).filter(Boolean)) {
        tokens.push(t.toLowerCase());
        // "router.pushUrl" also matches "pushurl"
        if (t.includes(".")) tokens.push(...t.split(".").filter((x) => x.length > 1).map((x) => x.toLowerCase()));
      }
      continue;
    }
    // Mixed / CJK: forward maximum matching (max 8 chars), fall back to bigrams.
    let i = 0;
    const chars = [...part];
    while (i < chars.length) {
      if (/[A-Za-z0-9_@]/.test(chars[i]!)) {
        let j = i;
        while (j < chars.length && /[A-Za-z0-9_@.]/.test(chars[j]!)) j++;
        tokens.push(chars.slice(i, j).join("").toLowerCase());
        i = j;
        continue;
      }
      let matched = 0;
      for (let len = Math.min(8, chars.length - i); len >= 2; len--) {
        const word = chars.slice(i, i + len).join("");
        if (vocab.has(word)) { tokens.push(word); matched = len; break; }
      }
      if (!matched) {
        if (i + 1 < chars.length && /\p{Script=Han}/u.test(chars[i + 1]!)) tokens.push(chars.slice(i, i + 2).join(""));
        else tokens.push(chars[i]!);
        matched = 1;
      }
      i += matched;
    }
  }
  return [...new Set(tokens.filter((t) => t.length > 0))].slice(0, 16);
}

/**
 * Snippet from the document's original text (segments.lead_text), not from the tokenised index
 * text, which repeats case variants and splits words ("[client] [Client] [id] [ID]"). Centred on the
 * first query term found; falls back to the index snippet only when a segment has no lead text.
 */
function readableSnippet(lead: string | undefined, indexSnippet: string, tokens: string[], max = 300) {
  const text = (lead ?? "").replace(/\s+/g, " ").trim();
  if (!text) return indexSnippet.replace(/\s+/g, " ").slice(0, max);
  const lower = text.toLowerCase();
  let hit = -1;
  for (const token of tokens) {
    const at = lower.indexOf(token.toLowerCase());
    if (at >= 0 && (hit < 0 || at < hit)) hit = at;
    if (hit === 0) break;
  }
  const start = Math.max(0, Math.min(hit - 60, text.length - max));
  return `${start > 0 ? "…" : ""}${text.slice(start, start + max)}${start + max < text.length ? "…" : ""}`;
}

/** Ids of the best-matching official documents for a text (no snippets; used to verify cloud sections). */
async function officialDocIds(handle: KnowledgeHandle, text: string, limit = 4) {
  const vocab = vocabulary(handle.db, handle);
  const tokens = tokenize(text, vocab).filter((t) => t.length > 1).slice(0, 8);
  if (!tokens.length) return [];
  const rows = handle.db.prepare(`
    SELECT d.document_id AS id FROM segments_fts JOIN segments s ON s.id = segments_fts.rowid JOIN documents d ON d.id = s.doc_id
    WHERE segments_fts MATCH ? AND d.catalog_id < 6 ORDER BY bm25(segments_fts) LIMIT 40`)
    .all(tokens.map((t) => `"${t.replaceAll('"', '""')}"`).join(" OR ")) as { id: string }[];
  return [...new Set(rows.map((r) => r.id))].slice(0, limit);
}

export async function search(query: string, options: { catalog?: Catalog | "all"; kind?: "docs" | "rules" | "all"; match?: "all_terms" | "any_term"; limit?: number; offset?: number } = {}) {
  const trimmed = query.trim();
  invariant(trimmed, "INVALID_INPUT", "query must not be empty");
  return withKnowledge(async (handle) => {
    const vocab = vocabulary(handle.db, handle);
    const tokens = tokenize(trimmed, vocab);
    invariant(tokens.length, "INVALID_INPUT", "query has no searchable terms");
    const limit = Math.min(options.limit ?? 8, 30);
    const offset = options.offset ?? 0;
    const quoted = tokens.map((t) => `"${t.replaceAll('"', '""')}"`);
    const catalogId = options.catalog && options.catalog !== "all" ? catalogs.indexOf(options.catalog) : null;
    const kindFilter = options.kind === "docs" ? "d.catalog_id < 6" : options.kind === "rules" ? "d.catalog_id >= 6" : "1";
    const sql = `
      SELECT d.document_id AS id, d.doc_title AS title, d.catalog_id AS catalog, s.section_title AS section,
             s.lead_text AS lead, snippet(segments_fts, 0, '[', ']', '…', 24) AS snippet, bm25(segments_fts) AS score
      FROM segments_fts JOIN segments s ON s.id = segments_fts.rowid JOIN documents d ON d.id = s.doc_id
      WHERE segments_fts MATCH ? AND (? IS NULL OR d.catalog_id = ?) AND ${kindFilter}
      ORDER BY score LIMIT ?`;
    const mode = options.match ?? "all_terms";
    const rows = handle.db.prepare(sql).all(quoted.join(mode === "all_terms" ? " AND " : " OR "), catalogId, catalogId, 200) as {
      id: string; title: string; catalog: number; section: string; lead: string; snippet: string; score: number;
    }[];
    // Collapse segments to documents, boosting title hits (the upstream reranker's main signal).
    const q = trimmed.toLowerCase();
    const best = new Map<string, (typeof rows)[number] & { rank: number }>();
    for (const row of rows) {
      const title = row.title.toLowerCase();
      // A complete API name in a multi-term query is stronger than a substring of a path.
      const titleMatch = (title.length > 2 && tokens.includes(title)) || tokens.every((t) => title.includes(t));
      const boost = title.includes(q) ? 4 : titleMatch ? 1.8 : tokens.some((t) => t.length > 2 && title.includes(t)) ? 1.25 : 1;
      const rank = row.score * boost; // bm25 is negative: larger magnitude is better
      const prev = best.get(row.id);
      if (!prev || rank < prev.rank) best.set(row.id, { ...row, rank });
    }
    const ranked = [...best.values()].sort((a, b) => a.rank - b.rank);
    return {
      query: trimmed, tokens, match: mode, pack: handle.pack.manifest.version, total: ranked.length,
      results: ranked.slice(offset, offset + limit).map((r) => ({
        id: r.id, title: r.title, catalog: catalogs[r.catalog] ?? r.catalog, origin: r.catalog < 6 ? "official" : "rules", section: r.section || undefined, snippet: readableSnippet(r.lead, r.snippet, tokens),
      })),
      next: ranked.length > offset + limit ? { offset: offset + limit } : null,
      pack_built: handle.pack.manifest.created_at,
      hint: ranked.length ? "Read a result with knowledge action=read id=<id>. For exact signatures and @since levels, the project SDK (code action=lsp op=hover) is authoritative." : "No match: try fewer API terms or explicitly set match=any_term",
    };
  });
}

/* ---------------------------------- read ---------------------------------- */

export async function read(id: string, options: { offset?: number; limit?: number; section?: string } = {}) {
  return withKnowledge(async (handle) => {
    const doc = handle.db.prepare("SELECT id, document_id, doc_title, catalog_id FROM documents WHERE document_id = ?").get(id) as
      | { id: number; document_id: string; doc_title: string; catalog_id: number } | undefined;
    invariant(doc, "NOT_FOUND", `Document ${id} not found`, undefined, "Use an id returned by knowledge search");
    const text = await readZipEntry(handle, `${doc.document_id}.md`);
    let content = text;
    if (options.section) {
      const lines = text.split("\n");
      const start = lines.findIndex((l) => /^#{1,6}\s/.test(l) && l.toLowerCase().includes(options.section!.toLowerCase()));
      if (start >= 0) {
        const level = /^(#+)/.exec(lines[start]!)![1]!.length;
        const end = lines.findIndex((l, i) => i > start && new RegExp(`^#{1,${level}}\\s`).test(l));
        content = lines.slice(start, end < 0 ? undefined : end).join("\n");
      }
    }
    const offset = options.offset ?? 0;
    const limit = Math.min(options.limit ?? 12000, 40000);
    const chunk = content.slice(offset, offset + limit);
    const headings = offset === 0 && content.length > limit ? text.split("\n").filter((l) => /^#{1,3}\s/.test(l)).map((l) => l.trim()).slice(0, 60) : undefined;
    return {
      id: doc.document_id, title: doc.doc_title, catalog: catalogs[doc.catalog_id] ?? doc.catalog_id,
      content: chunk, total_chars: content.length,
      next: offset + limit < content.length ? { offset: offset + limit } : null,
      ...(headings ? { outline: headings, hint: "Long document: pass section=<heading> to read one part" } : {}),
    };
  });
}

/*
 * Docs archive access: the central directory is indexed once (name -> entry), the
 * zip file handle stays open, and each read inflates a single entry. Upstream
 * archives store UTF-8 names without the UTF-8 flag, so names are decoded manually.
 */
type ZipIndex = { zip: import("yauzl").ZipFile; entries: Map<string, import("yauzl").Entry> };
function closeZip(zip: import("yauzl").ZipFile): Promise<void> {
  if (!zip.isOpen) return Promise.resolve();
  return new Promise((resolve) => { zip.once("close", resolve); zip.close(); });
}

async function openZipIndex(zipFile: string): Promise<ZipIndex> {
  const { openPromise } = await import("yauzl");
  const zip = await openPromise(zipFile, { lazyEntries: true, autoClose: false, decodeStrings: false });
  try {
    const entries: ZipIndex["entries"] = new Map();
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileNameRaw.toString("utf8");
      if (!name.endsWith("/")) entries.set(name, entry);
    }
    return { zip, entries };
  } catch (error) { await closeZip(zip); throw error; }
}

async function readZipEntry(handle: KnowledgeHandle, name: string): Promise<string> {
  handle.zip ??= openZipIndex(path.join(handle.dir, "docs.zip"));
  const { zip, entries } = await handle.zip;
  const entry = entries.get(name);
  invariant(entry, "NOT_FOUND", `${name} missing from docs archive`);
  const chunks: Buffer[] = [];
  for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

export async function catalog() {
  return withKnowledge(async (handle) => {
    const counts = handle.db.prepare("SELECT catalog_id, COUNT(*) AS n FROM documents GROUP BY catalog_id").all() as { catalog_id: number; n: number }[];
    return {
      pack: { version: handle.pack.manifest.version, origin: handle.pack.origin, sdk_api_range: handle.pack.manifest.sdk_api_range },
      catalogs: counts.map((c) => ({ name: catalogs[c.catalog_id] ?? String(c.catalog_id), documents: c.n })),
    };
  });
}

/* --------------------------------- update --------------------------------- */

// The upstream archive API is independent of our converted pack schema.
export const UPSTREAM_API_VERSION = 1;
type RemoteEntry = { version?: string; apiVersion?: number; kbSchema?: number; dist: { tarball: string; integrity: string } };
type RegistryMeta = { "dist-tags": Record<string, string>; versions: Record<string, RemoteEntry> };
type UpdateOptions = { version?: string; source?: string; force?: boolean };

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

async function registryMeta(name: string, signal?: AbortSignal): Promise<RegistryMeta> {
  const url = `${config().npm_registry.replace(/\/$/, "")}/${name.replace("/", "%2F")}`;
  // Full metadata includes custom apiVersion/kbSchema fields, unlike abbreviated install metadata.
  const response = await fetch(url, { signal: AbortSignal.any([AbortSignal.timeout(20000), ...(signal ? [signal] : [])]), headers: { accept: "application/json" } });
  invariant(response.ok, "HTTP_ERROR", `Registry returned ${response.status} for ${name}`, undefined, "Check network access or set npm_registry in the config");
  const meta: unknown = await response.json();
  invariant(record(meta) && record(meta["dist-tags"]) && record(meta.versions), "INVALID_INPUT", `Invalid registry metadata for ${name}`);
  return meta as RegistryMeta;
}

const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
function versionParts(version: string) {
  const match = typeof version === "string" ? semver.exec(version) : null;
  invariant(match && !(match[4]?.split(".").some((p) => /^0\d+$/.test(p))), "INVALID_INPUT", `Invalid registry version ${version}`);
  const core = match.slice(1, 4).map(Number);
  invariant(core.every(Number.isSafeInteger), "INVALID_INPUT", `Invalid registry version ${version}`);
  return { core, pre: match[4]?.split(".") };
}
function compareVersions(a: string, b: string) {
  const x = versionParts(a), y = versionParts(b);
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i]! > y.core[i]! ? 1 : -1;
  if (!x.pre || !y.pre) return x.pre ? -1 : y.pre ? 1 : 0;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === q) continue;
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) return BigInt(p) > BigInt(q) ? 1 : -1;
    if (pn !== qn) return pn ? -1 : 1;
    return p > q ? 1 : -1;
  }
  return 0;
}
function validateEntry(meta: RegistryMeta, version: string): RemoteEntry {
  versionParts(version);
  const entry = meta.versions[version];
  invariant(record(entry), "NOT_FOUND", `Knowledge version ${version} not found`);
  invariant(entry.version === version, "INVALID_INPUT", `Registry version mismatch for ${version}`);
  invariant(record(entry.dist) && typeof entry.dist.tarball === "string" && /^https?:\/\//.test(entry.dist.tarball)
    && typeof entry.dist.integrity === "string" && /^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.dist.integrity), "INVALID_INPUT", `Missing or invalid SHA512 dist metadata for ${version}`);
  try { new URL(entry.dist.tarball); } catch { throw new ToolError("INVALID_INPUT", `Invalid tarball URL for ${version}`); }
  return entry;
}
function sourceKind(options: UpdateOptions): "upstream" | "pack" | "file" {
  if (options.source === "upstream" || options.source === "pack") return options.source;
  if (options.source !== undefined) return "file";
  return config().kb_source;
}
async function resolveRemote(options: UpdateOptions, signal?: AbortSignal) {
  if (options.version !== undefined) versionParts(options.version);
  const source = sourceKind(options);
  invariant(source !== "file", "INVALID_INPUT", "Check-only supports registry sources (upstream or pack), not local tarballs or URLs; omit check to install the supplied file");
  const name = source === "upstream" ? config().kb_upstream_package : config().kb_package;
  const tag = source === "upstream" ? config().kb_upstream_tag : "latest";
  const meta = await registryMeta(name, signal);
  const latest = meta["dist-tags"][tag];
  invariant(typeof latest === "string" && latest.length, "INVALID_INPUT", `Registry has no ${tag} tag for ${name}`);
  const tagged = validateEntry(meta, latest);
  const version = options.version ?? latest;
  const entry = version === latest ? tagged : validateEntry(meta, version);
  const schema = (value: RemoteEntry) => source === "upstream" ? value.apiVersion : value.kbSchema;
  const supported = source === "upstream" ? UPSTREAM_API_VERSION : KB_SCHEMA;
  invariant(schema(entry) === supported, "INVALID_INPUT", `Knowledge version ${version} is incompatible or lacks schema metadata`,
    { package: name, version, tag, latest, apiVersion: entry.apiVersion, kbSchema: entry.kbSchema, supported },
    "Keep the current pack or explicitly select a supported version.");
  return {
    source, package: name, tag, latest, available_version: version, entry,
    compatibility: { supported_api_version: source === "upstream" ? UPSTREAM_API_VERSION : undefined,
      latest_compatible: schema(tagged) === supported, selected_compatible: true },
  };
}

async function localContentStatus(pack: ReturnType<typeof activePack>) {
  const { localKnowledgeContentSha256 } = await import("./kb-build.js");
  const current = localKnowledgeContentSha256();
  const installed = (pack?.manifest.sources.local as { content_sha256?: string } | undefined)?.content_sha256;
  const state = !installed ? "unknown" : installed === current ? "unchanged" : "changed";
  return { local_content: { installed: installed ?? null, current, state }, local_update_available: installed ? installed !== current : null, local_refresh_recommended: !installed || installed !== current };
}
function installedUpstream(pack: ReturnType<typeof activePack>) {
  return pack?.manifest.sources.upstream as { package?: string; version?: string } | undefined;
}
function upstreamNeedsUpdate(remote: Awaited<ReturnType<typeof resolveRemote>>, pack: ReturnType<typeof activePack>, explicit = false) {
  const installed = installedUpstream(pack);
  if (installed?.package !== remote.package || !installed?.version) return true;
  return explicit ? remote.available_version !== installed.version : compareVersions(remote.available_version, installed.version) > 0;
}

export async function status(checkRemote = false, signal?: AbortSignal, options: UpdateOptions = {}) {
  const pack = activePack();
  const installed = pack ? { version: pack.manifest.version, origin: pack.origin, created_at: pack.manifest.created_at, sdk_api_range: pack.manifest.sdk_api_range, counts: pack.manifest.counts, upstream_version: installedUpstream(pack)?.version } : null;
  const local = await localContentStatus(pack);
  if (!checkRemote) return { installed, ...local };
  const { entry, ...remote } = await resolveRemote(options, signal);
  const updateAvailable = remote.source === "upstream" ? upstreamNeedsUpdate({ ...remote, entry }, pack, !!options.version) : remote.available_version !== installed?.version;
  return { installed, ...local, ...remote, update_available: updateAvailable,
    ...(remote.source === "upstream" ? { upstream_update_available: updateAvailable, upstream: { installed_version: installedUpstream(pack)?.version ?? null, latest: remote.latest, available_version: remote.available_version, api_version: entry.apiVersion } } : {}) };
}

function downloadFailure(error: unknown, signal: AbortSignal): never {
  signal.throwIfAborted();
  const cause = error instanceof Error ? error.cause as { code?: unknown } | undefined : undefined;
  if (error instanceof TypeError && cause?.code === "UND_ERR_SOCKET")
    throw new ToolError("HTTP_ERROR", "Knowledge download transport failed", { phase: "download", transport_code: cause.code },
      "The active pack was preserved; inspect the transport cause before an explicit retry");
  throw error;
}

type Remote = Awaited<ReturnType<typeof resolveRemote>>;

async function download(url: string, work: string, signal: AbortSignal, integrity?: string) {
  const file = path.join(work, "download.tgz");
  const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(30 * 60000)]) })
    .catch((error) => downloadFailure(error, signal));
  invariant(response.ok && response.body, "HTTP_ERROR", `Download failed with HTTP ${response.status}`);
  const hash = integrity && crypto.createHash("sha512");
  const verify = new Transform({ transform(chunk, _encoding, done) {
    if (hash) hash.update(chunk);
    done(null, chunk);
  } });
  await pipeline(response.body, verify, fs.createWriteStream(file), { signal }).catch((error) => downloadFailure(error, signal));
  if (hash) invariant(`sha512-${hash.digest("base64")}` === integrity, "INTEGRITY_FAILED", "Downloaded archive failed integrity verification");
  return file;
}

async function preparePack(work: string, source: string, signal: AbortSignal, remote?: Remote) {
  const tarball = /^https?:\/\//.test(source) ? await download(source, work, signal, remote?.entry.dist.integrity) : path.resolve(source);
  const input = path.join(work, "input");
  fs.mkdirSync(input);
  const result = await run({ file: "tar", args: ["-xzf", tarball, "-C", input] }, { signal, timeoutMs: 600000, allowFailure: true });
  invariant(result.code === 0, "INVALID_INPUT", "Not a knowledge pack archive (.tgz expected)", { tail: result.stderr.slice(-300) });
  if (remote?.source === "upstream") {
    const { stageKnowledgePack, upstreamInput } = await import("./kb-build.js");
    return stageKnowledgePack(upstreamInput({ upstream: input }, remote), work, signal);
  }
  const dir = fs.existsSync(path.join(input, "package")) ? path.join(input, "package") : input;
  const manifest = readManifest(dir);
  invariant(!remote || manifest.version === remote.available_version, "INVALID_INPUT", "Archive version does not match the requested registry version");
  await validatePack(dir, manifest, signal);
  return { dir, manifest };
}

async function installPack(root: string, dir: string, manifest: Manifest, signal: AbortSignal) {
  const directory = `${manifest.version}-${crypto.randomBytes(8).toString("hex")}`;
  const destination = path.join(root, directory);
  // Collection may run while a Windows reader holds current.json open.
  const { previous, release } = await storageGuard((db) => {
    signal.throwIfAborted();
    const previous = activePack(), release = pinStorage(db, destination);
    fs.renameSync(dir, destination);
    return { previous, release };
  });
  let published = false;
  try {
    const pointer = JSON.stringify({ version: manifest.version, directory,
      previous: previous?.origin === "updated" ? path.basename(previous.dir) : null, at: new Date().toISOString() });
    await atomicWrite(path.join(root, "current.json"), pointer, { signal, guard: (promote) => storageGuard(() => {
      invariant(activePack()?.dir === previous?.dir, "CONFLICT", "Knowledge pack changed during installation");
      promote();
    }) });
    published = true;
  } finally {
    await release();
    if (!published) reportCleanup(await removeStorage(destination));
  }
  await closeKnowledge();
  requestStorageCleanup();
  reportCleanup(await collectStorage(true));
  return { updated: true, version: manifest.version, previous: previous ? `${previous.manifest.version} (${previous.origin})` : null, counts: manifest.counts };
}

/** Select an input before downloading. All sources share one staging area and one atomic switch. */
export async function update(options: UpdateOptions, signal: AbortSignal): Promise<{
  updated: boolean; version: string; reason?: string; previous?: string | null; counts?: Record<string, number>;
} & Partial<Omit<Remote, "entry">>> {
  const kind = sourceKind(options);
  invariant(kind !== "file" || !options.version, "INVALID_INPUT", "version is only supported for registry sources, not a file or URL");
  const current = activePack();
  const remote = kind === "file" ? undefined : await resolveRemote(options, signal);
  const source = remote?.entry.dist.tarball ?? options.source;
  invariant(source && (/^https?:\/\//.test(source) || fs.existsSync(source)), "INVALID_INPUT", "source must be upstream, pack, an existing local tarball or an HTTP(S) URL");
  let details;
  if (remote?.source === "upstream") {
    const { entry, ...metadata } = remote;
    details = metadata;
    if (!options.force && current && !upstreamNeedsUpdate(remote, current, !!options.version)
      && (await localContentStatus(current)).local_content.state === "unchanged")
      return { updated: false, version: current.manifest.version, reason: "upstream and local content already installed", ...details };
  } else if (remote && !options.force && current?.manifest.version === remote.available_version) {
    return { updated: false, version: remote.available_version, reason: "already installed" };
  }
  const root = kbRoot(), work = path.join(root, `.tmp-${crypto.randomBytes(8).toString("hex")}`);
  try {
    return await temporaryStorage(work, async () => {
      const { dir, manifest } = await preparePack(work, source, signal, remote);
      return { ...await installPack(root, dir, manifest, signal), ...details };
    });
  } finally { scheduleCleanup(1000); }
}

export async function rollback() {
  const pointer = path.join(kbRoot(), "current.json");
  const { before, candidate, release } = await storageGuard((db) => {
    const current = readKnowledgePointer(kbRoot());
    invariant(current, "NOT_FOUND", "No updated pack to roll back from");
    const candidate = current.previous;
    return { before: current.raw, candidate, release: candidate ? pinStorage(db, path.join(kbRoot(), candidate)) : undefined };
  });
  try {
    if (candidate) {
      const dir = path.join(kbRoot(), candidate), manifest = readManifest(dir);
      invariant(candidate.slice(0, -17) === manifest.version, "INVALID_INPUT", "Rollback directory version does not match its manifest");
      await validatePack(dir, manifest);
    }
    const guard = (promote: () => void) => storageGuard(() => {
      invariant(fs.readFileSync(pointer, "utf8") === before, "CONFLICT", "Knowledge pack changed while validating rollback");
      promote();
    });
    if (candidate) {
      const manifest = readManifest(path.join(kbRoot(), candidate));
      await atomicWrite(pointer, JSON.stringify({ version: manifest.version, directory: candidate, previous: null, at: new Date().toISOString() }), { guard });
    } else await guard(() => fs.rmSync(pointer));
  } finally { await release?.(); }
  await closeKnowledge();
  requestStorageCleanup();
  reportCleanup(await collectStorage(true));
  scheduleCleanup(1000);
  const active = activePack();
  return { rolled_back_to: active ? `${active.manifest.version} (${active.origin})` : "none" };
}

/* ---------------------------------- cloud ---------------------------------- */

export async function cloudSearch(query: string, signal: AbortSignal) {
  const { credentials, serviceBase } = await import("./auth.js");
  const auth = await credentials("codegenie", signal);
  const base = await serviceBase(auth.region, "spaceintroduce", signal);
  const response = await fetch(base + "/codeGenie/bigSearch", {
    method: "POST", redirect: "error", headers: { Authorization: auth.access, "Content-Type": "application/json" },
    body: JSON.stringify({ question: query }), signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
  });
  invariant(response.ok, response.status === 401 ? "AUTH_REQUIRED" : "HTTP_ERROR", `Cloud knowledge returned HTTP ${response.status}`);
  const data = await response.json();
  invariant(data?.error_code !== 4016, "AUTH_REQUIRED", "Cloud knowledge login expired", undefined, "Use auth action=login provider=codegenie");
  const prompt: string | undefined = data?.body?.answer?.prompt;
  invariant(data?.code === 200 && typeof prompt === "string", "HTTP_ERROR", "Cloud knowledge returned no answer");
  const marker = "【检索信息】：";
  const content = prompt.includes(marker) ? prompt.slice(prompt.indexOf(marker) + marker.length) : prompt;
  const labelStart = Date.now();
  const labelled = activePack()
    ? await withKnowledge(async (handle) => labelCloudSources(content, await officialLookup(handle)))
    : await labelCloudSources(content, undefined);
  const labelMs = Date.now() - labelStart;
  const packed = packCloudSections(labelled.sections, 12000);
  // Nothing is dropped: the complete labelled answer (every section, untruncated) is saved as an
  // artifact, and each source records the line where its section starts, so any section that is
  // shortened or not shown inline can be read in full with job action=read.
  const lines = new Map<number, number>();
  let line = 0;
  const full = labelled.sections.map(({ n, text }) => {
    lines.set(n, line);
    const section = text.endsWith("\n") ? text : text + "\n";
    line += section.split("\n").length - 1;
    return section;
  }).join("");
  const { saveArtifact } = await import("../core/artifacts.js");
  const artifact = await saveArtifact(full);
  const incomplete = packed.omitted > 0 || packed.clipped.size > 0;
  return {
    source: "cloud",
    label_ms: labelMs,
    authority: AUTHORITY,
    counts: Object.fromEntries((["official", "official_other_platform", "unverified"] as const).map((o) => [o, labelled.sources.filter((s) => s.origin === o).length])),
    // Every section CodeGenie returned: shown full / excerpt / omitted inline, and where to read it whole.
    sources: labelled.sources.map(({ why: _why, ...s }) => ({ ...s, title: s.title.slice(0, 60), shown: packed.shown.has(s.n) ? (packed.clipped.has(s.n) ? "excerpt" : "full") : "omitted", line: lines.get(s.n) })),
    content: packed.content,
    full_artifact: artifact.artifact_id,
    ...(incomplete ? { hint: `Inline content is prioritised (official first). The complete answer, every section untruncated, is in full_artifact: job action=read artifact_id=${artifact.artifact_id} line=<source.line> limit=80 (or grep=...). Official sections with local_doc can also be read locally with knowledge action=read id=<local_doc>.` } : {}),
  };
}

/**
 * Inline view within `budget` characters: official sections first (in CodeGenie's order, an even
 * share each), then short unverified excerpts. CodeGenie returns dozens of sections; taking the first
 * N characters used to show mostly blog posts. The full answer is always saved as an artifact.
 */
export function packCloudSections(sections: { n: number; origin: CloudOrigin; text: string; doc?: string }[], budget: number) {
  const shown = new Set<number>(), clipped = new Set<number>();
  const out: string[] = [];
  let used = 0;
  const rank: Record<CloudOrigin, number> = { official: 0, official_other_platform: 1, unverified: 2 };
  const ordered = [...sections].sort((a, b) => rank[a.origin] - rank[b.origin]);
  const seenDocs = new Set<string>();
  // Room for a short excerpt of every official page before any gets its full share, and a few
  // unverified excerpts (flagged, as leads only) after them.
  const officialCount = ordered.filter((s) => s.origin === "official").length;
  const officialCap = Math.max(1200, Math.min(3000, Math.floor((budget * 0.85) / Math.max(1, officialCount))));
  for (const s of ordered) {
    // CodeGenie often returns the same official page several times; show it once.
    if (s.doc) { if (seenDocs.has(s.doc)) continue; seenDocs.add(s.doc); }
    const cap = s.origin === "official" ? officialCap : 600;
    const room = budget - used;
    if (room < 300) break;
    const max = Math.min(cap, room);
    const marker = "…\n";
    const text = s.text.length > max ? s.text.slice(0, Math.min(cap, room - marker.length)) + marker : s.text;
    if (s.text.length > max) clipped.add(s.n);
    shown.add(s.n);
    out.push(text);
    used += text.length;
  }
  return { content: out.join(""), shown, clipped, omitted: sections.length - shown.size };
}

/* ------------------------------ source authority ------------------------------ */

/** Precedence when sources disagree (shown to agents with cloud answers and in tool docs). */
export const AUTHORITY = "When sources disagree: 1) the project's SDK declarations (code action=lsp op=hover/definition) and a successful build win; "
  + "2) official docs: local pack results and matching cloud text (read local_doc and prefer the project's API level). Cloud official labels verify text overlap, not the page's publisher; "
  + "official_other_platform matches text for Android/Java (HMS Core) or Cangjie, not ArkTS API; "
  + "3) cloud sections marked unverified: never use them as the API contract, only as hints to verify.";

/** Official doc titles of the local pack -> document ids. */
async function officialTitleIndex(handle: KnowledgeHandle) {
  const rows = handle.db.prepare("SELECT document_id, doc_title FROM documents WHERE catalog_id < 6").all() as { document_id: string; doc_title: string }[];
  const index = new Map<string, string[]>();
  for (const r of rows) {
    const key = normTitle(r.doc_title);
    const list = index.get(key);
    if (list) list.push(r.document_id); else index.set(key, [r.document_id]);
  }
  return index;
}
const normTitle = (t: string) => t.replace(/\s+/g, "").toLowerCase();

/**
 * Candidate official documents for a cloud section: docs with the same title (also without a
 * "Kit/服务-" prefix) plus the best full-text hits for two distinctive sentences of the body.
 */
async function officialLookup(handle: KnowledgeHandle): Promise<OfficialLookup> {
  const titles = await officialTitleIndex(handle);
  const cache = new Map<string, Set<string>>();
  return async function* (title, body) {
    const seen = new Set<string>();
    const candidates = async (ids: Iterable<string>) => {
      const group = new Map<string, Set<string>>();
      for (const id of ids) {
        if (seen.size === 16) break;
        if (seen.has(id)) continue;
        seen.add(id);
        if (!cache.has(id)) cache.set(id, windows(await readZipEntry(handle, `${id}.md`)));
        group.set(id, cache.get(id)!);
      }
      return group;
    };
    const names = [title, title.replace(/^[\w\s]*?(Kit|服务|Service)\s*[-－:：]?\s*/i, ""), title.replace(/^.*?[-－]/, "")];
    yield await candidates(names.filter(Boolean).flatMap((c) => titles.get(normTitle(c)) ?? []));
    const sentences = body.replace(/[#*`>|]/g, " ").split(/[。！？\n]/).map((s) => s.trim()).filter((s) => s.length >= 16).sort((a, b) => b.length - a.length);
    for (const q of [title, ...sentences.slice(0, 2).map((s) => s.slice(0, 60))]) {
      if (seen.size === 16) break;
      yield await candidates(await officialDocIds(handle, q));
    }
  };
}

/**
 * official: the section's text is found in an official document of the local pack (verified by text
 *   overlap, not by title). This verifies matching text, not the cloud page's publisher;
 * official_other_platform: official Huawei text for another platform/language (HMS Core Android/Java,
 *   Cangjie) — authoritative for that platform, not for ArkTS;
 * unverified: no verified local match or insufficient text.
 */
type CloudOrigin = "official" | "official_other_platform" | "unverified";
interface CloudSource { n: number; title: string; origin: CloudOrigin; local_doc?: string; overlap?: number; why: string }

/** Sample the section every six characters and index every window of each candidate document. */
export function windows(text: string, step = 1) {
  const t = text.replace(/[#*`>|\-[\]()\s]/g, "");
  const out = new Set<string>();
  for (let i = 0; i + 12 <= t.length; i += step) out.add(t.slice(i, i + 12));
  return out;
}

const OTHER_PLATFORM = /AbilitySlice|HiLogLabel|\bEMUI\b|HMS Core（APK）|HMS Core\(APK\)|onNewToken|public class \w+ extends|```(java|kotlin)|```cangjie|import kit\.\w+\.\*|仓颉API/;

type OfficialLookup = (title: string, body: string) => AsyncIterable<Map<string, Set<string>>>;

/**
 * CodeGenie returns numbered sections "[n]网页标题：T|||网页时间：|||网页分类：|||网页内容：..." that mix Huawei's
 * official docs with community blog posts, without saying which is which. Titles cannot tell them
 * apart (community posts reuse official titles and republish official text; official pages have
 * generic titles), so each section is judged by its text: shared text with an official document of
 * the local pack (>= 50% of its 12-character shingles) makes it official, and that document becomes
 * local_doc. A Codelab mention, platform-specific code, or a local search miss cannot identify the
 * publisher; unmatched text stays unverified. A failed lookup aborts the search.
 */
export async function labelCloudSources(content: string, lookup: OfficialLookup | undefined) {
  const sources: CloudSource[] = [];
  const sections: { n: number; origin: CloudOrigin; text: string; doc?: string }[] = [];
  const header = /^\[(\d+)\]网页标题：(.*?)\|\|\|网页时间：(.*?)\|\|\|网页分类：(.*?)\|\|\|网页内容：/;
  const seen = new Set<number>();
  for (const part of content.trimStart().split(/(?=^\[\d+\]网页标题：)/m)) {
    const m = header.exec(part);
    invariant(m, "HTTP_ERROR", "Malformed cloud knowledge section");
    const n = Number(m[1]), title = m[2]!.trim(), body = part.slice(m[0].length);
    invariant(Number.isSafeInteger(n) && !seen.has(n) && title && body.trim(), "HTTP_ERROR", "Invalid or duplicate cloud knowledge section");
    seen.add(n);
    const sh = windows(body, 6);
    let best: { id: string; overlap: number } | undefined;
    if (lookup && sh.size >= 5) {
      for await (const group of lookup(title, body)) {
        for (const [id, doc] of group) {
          let hits = 0;
          for (const snippet of sh) if (doc.has(snippet)) hits++;
          const overlap = hits / sh.size;
          if (!best || overlap > best.overlap) best = { id, overlap };
        }
        if (best && best.overlap >= 0.5) break;
      }
    }
    const overlap = best ? Math.round(best.overlap * 100) / 100 : 0;
    const doc = best && best.overlap >= 0.5 ? best.id : undefined;
    const origin = doc ? (OTHER_PLATFORM.test(body) ? "official_other_platform" : "official") : "unverified";
    const why = doc ? `text found in official doc ${doc} (${Math.round(overlap * 100)}% shared)`
      : sh.size < 5 ? "too short to verify"
      : !lookup ? "local pack unavailable" : best ? `insufficient text overlap with official doc (${Math.round(overlap * 100)}%); publisher unverified`
      : "no matching text verified in the local official pack; publisher unverified";
    sources.push({ n, title, origin, ...(doc ? { local_doc: doc } : {}), ...(best ? { overlap } : {}), why });
    const label = origin === "official" ? "官方文档/official — 正文匹配本地文档，发布者未核实"
      : origin === "official_other_platform" ? "官方文档·非 ArkTS 平台/official_other_platform — 正文匹配，仅适用于该平台，发布者未核实"
      : "未确认来源/unverified — 需自行核实，不能作为 API 依据";
    const text = `[${n}]【${label}】网页标题：${title}|||网页内容：${body}`;
    sections.push({ n, origin, text, ...(doc ? { doc } : {}) });
  }
  return { sources, sections, content: sections.map((s) => s.text).join("") };
}
