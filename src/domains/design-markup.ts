import { parse as html, type DefaultTreeAdapterTypes as HTML } from "parse5";
import { invariant, ToolError } from "../core/errors.js";

export interface Element {
  tag: string;
  attrs: Record<string, string>;
  children: (Element | string)[];
  inlineSvg?: string;
}

interface SimpleSelector {
  tag?: string;
  id?: string;
  classes: string[];
}

interface SelectorPart {
  simple: SimpleSelector;
  combinator: " " | ">" | null;
}

interface CssRule {
  parts: SelectorPart[];
  specificity: [number, number, number, number];
  declarations: [string, string][];
}

interface AncestorNode {
  tag: string;
  id?: string;
  classes: string[];
}

const MAX_CSS_BYTES = 65_536;
const MAX_CSS_RULES = 500;
const UNSUPPORTED_HTML_TAGS = new Set(["script", "iframe", "object", "embed", "canvas", "video", "audio"]);
const INHERITED_TEXT_PROPS = new Set(["color", "font-size", "font-weight", "font-style", "line-height", "letter-spacing", "text-align", "white-space"]);
const TEXT_STYLE_TAGS = new Set(["span", "p", "h1", "h2", "h3", "h4", "h5", "h6", "label", "button", "a", "strong", "b", "em", "i", "small", "code", "input", "textarea"]);

function stripCssComments(css: string): string {
  let out = "";
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch === "'" || ch === '"') {
      const q = ch;
      out += ch;
      for (i++; i < css.length && css[i] !== q; i++) {
        out += css[i];
        if (css[i] === "\\" && i + 1 < css.length) out += css[++i];
      }
      if (i < css.length) out += q;
      continue;
    }
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      invariant(end >= 0, "INVALID_INPUT", "Unclosed CSS comment in <style>");
      i = end + 1;
      out += " ";
      continue;
    }
    out += ch;
  }
  return out;
}

function splitTopLevel(input: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0, quote = "", start = 0;
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && depth > 0) depth--;
    else if (depth === 0 && c === sep) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function parseDeclarations(raw: string): [string, string][] {
  const result: [string, string][] = [];
  for (const decl of splitTopLevel(raw, ";").map((s) => s.trim()).filter(Boolean)) {
    const colon = decl.indexOf(":");
    invariant(colon > 0, "INVALID_INPUT", "Invalid CSS declaration", { declaration: decl });
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const val = decl.slice(colon + 1).trim();
    invariant(/^(?:--[a-zA-Z0-9_-]+|[a-z-]+)$/.test(prop) && val.length > 0, "INVALID_INPUT", "Invalid CSS property or value", { declaration: decl });
    result.push([prop, val]);
  }
  return result;
}

function parseCompound(token: string): SimpleSelector {
  invariant(!/[:[\]+~]/.test(token), "CAPABILITY_UNAVAILABLE", "Pseudo-classes, attribute selectors and sibling combinators are unsupported in <style>", { selector: token });
  let rest = token;
  let tag: string | undefined;
  const tagMatch = /^(\*|[a-zA-Z][a-zA-Z0-9-]*)/.exec(rest);
  if (tagMatch) {
    tag = tagMatch[1]!.toLowerCase();
    rest = rest.slice(tagMatch[0].length);
  }
  let id: string | undefined;
  const classes: string[] = [];
  while (rest.length) {
    const part = /^([#.])([a-zA-Z_-][a-zA-Z0-9_-]*)/.exec(rest);
    invariant(part, "CAPABILITY_UNAVAILABLE", "Unsupported CSS selector syntax", { selector: token });
    if (part[1] === "#") {
      invariant(id === undefined, "CAPABILITY_UNAVAILABLE", "Multiple IDs in one CSS compound selector are unsupported", { selector: token });
      id = part[2]!;
    } else {
      classes.push(part[2]!);
    }
    rest = rest.slice(part[0].length);
  }
  invariant(tag !== undefined || id !== undefined || classes.length > 0, "INVALID_INPUT", "Empty CSS selector", { selector: token });
  return { tag, id, classes };
}

function parseSelector(raw: string, order: number, declarations: [string, string][]): CssRule {
  const normalized = raw.trim().replace(/\s*>\s*/g, " > ").replace(/\s+/g, " ");
  invariant(normalized.length > 0, "INVALID_INPUT", "Empty CSS selector");
  const tokens = normalized.split(" ");
  const parts: SelectorPart[] = [];
  let pending: " " | ">" | null = null;
  let ids = 0, classCount = 0, tags = 0;
  for (const tok of tokens) {
    if (tok === ">") {
      invariant(parts.length > 0 && pending !== ">", "INVALID_INPUT", "Invalid '>' combinator in CSS selector", { selector: raw });
      pending = ">";
      continue;
    }
    const simple = parseCompound(tok);
    if (simple.id) ids++;
    classCount += simple.classes.length;
    if (simple.tag && simple.tag !== "*") tags++;
    parts.push({ simple, combinator: parts.length === 0 ? null : pending ?? " " });
    pending = null;
  }
  invariant(pending === null && parts.length > 0, "INVALID_INPUT", "Incomplete CSS selector", { selector: raw });
  return { parts, specificity: [ids, classCount, tags, order], declarations };
}

function parseStylesheet(cssBlocks: string[]) {
  const combined = cssBlocks.join("\n");
  invariant(Buffer.byteLength(combined) <= MAX_CSS_BYTES, "INVALID_INPUT", "Total <style> CSS exceeds 64 KiB");
  const clean = stripCssComments(combined);
  const vars = new Map<string, string>();
  const rules: CssRule[] = [];
  let i = 0;
  let order = 0;
  while (i < clean.length) {
    while (i < clean.length && /\s/.test(clean[i]!)) i++;
    if (i >= clean.length) break;
    if (clean[i] === "@") {
      const ruleName = /^@([a-zA-Z-]+)/.exec(clean.slice(i))?.[1] ?? "@";
      throw new ToolError("CAPABILITY_UNAVAILABLE", `CSS at-rule @${ruleName} is unsupported`, { rule: `@${ruleName}` });
    }
    const brace = clean.indexOf("{", i);
    invariant(brace > i, "INVALID_INPUT", "Malformed CSS rule in <style>");
    const selText = clean.slice(i, brace).trim();
    const close = clean.indexOf("}", brace + 1);
    invariant(close > brace, "INVALID_INPUT", "Unclosed CSS rule block in <style>");
    const body = clean.slice(brace + 1, close);
    i = close + 1;
    const decls = parseDeclarations(body);
    if (!decls.length) continue;
    for (const rawSel of splitTopLevel(selText, ",")) {
      const s = rawSel.trim();
      if (s === ":root" || s === "html") {
        for (const [k, v] of decls) {
          if (k.startsWith("--")) vars.set(k, v);
          else if (s === ":root") throw new ToolError("CAPABILITY_UNAVAILABLE", "Only CSS custom properties (--*) are supported on :root");
        }
        if (s === ":root") continue;
      }
      invariant(rules.length < MAX_CSS_RULES, "INVALID_INPUT", "Stylesheet exceeds 500 CSS rules");
      rules.push(parseSelector(s, order++, decls));
    }
  }
  return { vars, rules };
}

function matchesCompound(simple: SimpleSelector, node: AncestorNode) {
  if (simple.tag && simple.tag !== "*" && simple.tag !== node.tag) return false;
  if (simple.id && simple.id !== node.id) return false;
  for (const cls of simple.classes) if (!node.classes.includes(cls)) return false;
  return true;
}

function matchesRule(parts: SelectorPart[], chain: AncestorNode[]): boolean {
  const last = parts.at(-1)!;
  const self = chain.at(-1)!;
  if (!matchesCompound(last.simple, self)) return false;
  let chainIdx = chain.length - 2;
  for (let p = parts.length - 2; p >= 0; p--) {
    const combinator = parts[p + 1]!.combinator;
    const target = parts[p]!.simple;
    if (combinator === ">") {
      if (chainIdx < 0 || !matchesCompound(target, chain[chainIdx]!)) return false;
      chainIdx--;
    } else {
      while (chainIdx >= 0 && !matchesCompound(target, chain[chainIdx]!)) chainIdx--;
      if (chainIdx < 0) return false;
      chainIdx--;
    }
  }
  return true;
}

function resolveVars(value: string, vars: Map<string, string>, depth = 0): string {
  if (!value.includes("var(")) return value;
  invariant(depth < 8, "INVALID_INPUT", "CSS var() nesting exceeds 8 levels", { value });
  let out = "";
  for (let i = 0; i < value.length; i++) {
    if (value.startsWith("var(", i)) {
      let d = 1, j = i + 4, quote = "";
      for (; j < value.length && d > 0; j++) {
        const c = value[j]!;
        if (quote) { if (c === "\\") j++; else if (c === quote) quote = ""; continue; }
        if (c === "'" || c === '"') quote = c;
        else if (c === "(") d++;
        else if (c === ")") d--;
      }
      invariant(d === 0, "INVALID_INPUT", "Unclosed var() expression", { value });
      const inner = value.slice(i + 4, j - 1);
      const comma = splitTopLevel(inner, ",");
      const name = comma[0]!.trim();
      invariant(/^--[a-zA-Z0-9_-]+$/.test(name), "INVALID_INPUT", "Invalid CSS variable name", { name });
      const resolved = vars.get(name);
      if (resolved !== undefined) out += resolveVars(resolved, vars, depth + 1);
      else if (comma.length > 1) out += resolveVars(comma.slice(1).join(",").trim(), vars, depth + 1);
      else throw new ToolError("CAPABILITY_UNAVAILABLE", `Unresolved CSS variable ${name}`, { variable: name });
      i = j - 1;
    } else {
      out += value[i];
    }
  }
  return out;
}

function serializeSvg(node: HTML.Element): string {
  const escAttr = (v: string) => v.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const escText = (v: string) => v.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const renderNode = (n: HTML.ChildNode, root: boolean): string => {
    if (n.nodeName === "#comment") return "";
    if ("value" in n) return escText(n.value);
    invariant("tagName" in n, "CAPABILITY_UNAVAILABLE", "Unsupported node inside inline <svg>");
    const attrs = n.attrs.map((a) => `${a.name}="${escAttr(a.value)}"`);
    if (root && !n.attrs.some((a) => a.name === "xmlns")) attrs.unshift('xmlns="http://www.w3.org/2000/svg"');
    const open = attrs.length ? `<${n.tagName} ${attrs.join(" ")}` : `<${n.tagName}`;
    if (!n.childNodes.length) return `${open}/>`;
    return `${open}>${n.childNodes.map((c) => renderNode(c, false)).join("")}</${n.tagName}>`;
  };
  return renderNode(node, true);
}

function collectStyles(node: HTML.ChildNode, blocks: string[]) {
  if (!("tagName" in node)) return;
  const tag = node.tagName.toLowerCase();
  if (tag === "style") {
    const media = node.attrs.find((a) => a.name.toLowerCase() === "media")?.value.trim();
    invariant(!media || media === "all" || media === "screen", "CAPABILITY_UNAVAILABLE", "Unsupported <style media> query", { media });
    blocks.push(node.childNodes.map((c) => ("value" in c ? c.value : "")).join(""));
    return;
  }
  for (const child of node.childNodes) collectStyles(child, blocks);
}

export function readHtml(source: string): Element {
  const trimmed = source.trim();
  invariant(trimmed.length > 0, "INVALID_INPUT", "Design HTML is empty");
  const wrapped = /<(?:!doctype|html|body)\b/i.test(trimmed) ? source : `<!doctype html><html><body>${source}</body></html>`;
  const document = html(wrapped, {
    onParseError(error) {
      invariant(error.code === "missing-doctype", "INVALID_INPUT", "Invalid design HTML", { code: error.code, line: error.startLine });
    },
  });
  const root = document.childNodes.find((child): child is HTML.Element => "tagName" in child && child.tagName === "html")!;
  const head = root.childNodes.find((child): child is HTML.Element => "tagName" in child && child.tagName === "head");
  if (head) {
    for (const child of head.childNodes) {
      if (!("tagName" in child)) continue;
      const t = child.tagName.toLowerCase();
      if (t === "link") {
        const rel = child.attrs.find((a) => a.name.toLowerCase() === "rel")?.value.toLowerCase();
        if (rel === "stylesheet" || child.attrs.some((a) => a.name.toLowerCase() === "href"))
          throw new ToolError("CAPABILITY_UNAVAILABLE", "External stylesheets (<link>) are unsupported; inline CSS or <style> tags");
      }
      invariant(["title", "meta", "style"].includes(t), "CAPABILITY_UNAVAILABLE", `Unsupported <head> tag <${t}>`, { tag: t });
    }
  }
  const styleBlocks: string[] = [];
  collectStyles(root, styleBlocks);
  const { vars, rules } = parseStylesheet(styleBlocks);
  const body = root.childNodes.find((child): child is HTML.Element => "tagName" in child && child.tagName === "body")!;
  let nodes = 0;

  function visit(node: HTML.ChildNode, chain: AncestorNode[], inherited: Map<string, string>, depth: number): Element | string | undefined {
    invariant(depth < 32, "INVALID_INPUT", "Design markup is nested too deeply");
    if (node.nodeName === "#comment") return;
    if ("value" in node) return node.value;
    invariant("tagName" in node, "CAPABILITY_UNAVAILABLE", "Unsupported HTML node", { node: node.nodeName });
    const tag = node.tagName.toLowerCase();
    if (tag === "style") return;
    if (tag === "link") throw new ToolError("CAPABILITY_UNAVAILABLE", "External <link> stylesheets are unsupported");
    invariant(!UNSUPPORTED_HTML_TAGS.has(tag), "CAPABILITY_UNAVAILABLE", `Unsupported dynamic/media HTML tag <${tag}>`, { tag });
    const rawAttrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name.toLowerCase(), value]));
    for (const name of Object.keys(rawAttrs))
      invariant(!name.startsWith("on"), "CAPABILITY_UNAVAILABLE", "Inline event handler attributes are unsupported", { tag, attribute: name });

    const id = rawAttrs.id?.trim() || undefined;
    const classes = (rawAttrs.class ?? "").split(/\s+/).filter(Boolean);
    const nextChain = [...chain, { tag, id, classes }];

    // Cascade matching rules sorted by specificity, then overlay inline style.
    const matched = rules
      .filter((r) => matchesRule(r.parts, nextChain))
      .sort((a, b) => a.specificity[0] - b.specificity[0] || a.specificity[1] - b.specificity[1] || a.specificity[2] - b.specificity[2] || a.specificity[3] - b.specificity[3]);

    const localVars = new Map(vars);
    const computed = new Map<string, string>();
    for (const r of matched) {
      for (const [k, v] of r.declarations) {
        if (k.startsWith("--")) localVars.set(k, v);
        else computed.set(k, v);
      }
    }
    if (rawAttrs.style) {
      for (const [k, v] of parseDeclarations(rawAttrs.style)) {
        if (k.startsWith("--")) localVars.set(k, v);
        else computed.set(k, v);
      }
    }
    for (const [k, v] of computed) computed.set(k, resolveVars(v, localVars));

    if (rawAttrs.hidden !== undefined || computed.get("display")?.toLowerCase() === "none") return;
    invariant(++nodes <= 500, "INVALID_INPUT", "Design markup exceeds 500 elements");

    // Inherit parent typography into element & descendants.
    const nextInherited = new Map(inherited);
    for (const prop of INHERITED_TEXT_PROPS) {
      const own = computed.get(prop);
      if (own !== undefined) nextInherited.set(prop, own);
      else if (inherited.has(prop) && TEXT_STYLE_TAGS.has(tag)) computed.set(prop, inherited.get(prop)!);
    }

    const attrs = { ...rawAttrs };
    delete attrs.class;
    if (computed.size) attrs.style = [...computed].map(([k, v]) => `${k}:${v}`).join(";");
    else delete attrs.style;

    if (tag === "svg") {
      const inlineSvg = serializeSvg(node);
      if (!computed.has("width") && !attrs.width) {
        const vb = attrs.viewbox?.trim().split(/[\s,]+/);
        if (vb?.length === 4 && Number(vb[2]) > 0 && Number(vb[3]) > 0) {
          attrs.width = vb[2]!;
          if (!computed.has("height") && !attrs.height) attrs.height = vb[3]!;
        }
      }
      const imgAttrs: Record<string, string> = { src: "__inline_svg__" };
      if (attrs.style) imgAttrs.style = attrs.style;
      if (attrs.id) imgAttrs.id = attrs.id;
      if (attrs["aria-label"] || attrs.alt) imgAttrs.alt = attrs["aria-label"] ?? attrs.alt!;
      if (attrs.width) imgAttrs.width = attrs.width;
      if (attrs.height) imgAttrs.height = attrs.height;
      return { tag: "img", attrs: imgAttrs, children: [], inlineSvg };
    }

    const children = node.childNodes
      .map((child) => visit(child, nextChain, nextInherited, depth + 1))
      .filter((child): child is Element | string => child !== undefined);

    // Annotate bare text children inside containers with inherited text styles if needed.
    const resolvedChildren = children.map((child) => {
      if (typeof child !== "string" || TEXT_STYLE_TAGS.has(tag)) return child;
      if (!child.replace(/\s+/g, " ").trim()) return child;
      const textStyles: string[] = [];
      for (const prop of INHERITED_TEXT_PROPS) if (nextInherited.has(prop)) textStyles.push(`${prop}:${nextInherited.get(prop)!}`);
      return textStyles.length ? { tag: "span", attrs: { style: textStyles.join(";") }, children: [child] } : child;
    });

    // Containers hold INHERITED_TEXT_PROPS only for descendants; strip them here unless explicitly needed (e.g. color on <hr>).
    if (!TEXT_STYLE_TAGS.has(tag) && attrs.style) {
      const filtered = [...computed].filter(([k]) => !INHERITED_TEXT_PROPS.has(k) || (tag === "hr" && k === "color"));
      if (filtered.length) attrs.style = filtered.map(([k, v]) => `${k}:${v}`).join(";");
      else delete attrs.style;
    }

    return { tag, attrs, children: resolvedChildren };
  }

  const rootElement = visit(body, [], new Map(), 0);
  invariant(rootElement && typeof rootElement !== "string", "INVALID_INPUT", "The source <body> is hidden or empty");
  return rootElement;
}
