import { invariant } from "../core/errors.js";
import type { Element } from "./design-markup.js";

const CONTAINERS = new Set(["body", "div", "main", "section", "article", "header", "footer", "aside", "nav", "ul", "ol", "li", "form", "figure", "figcaption", "blockquote", "a"]);
const LABELS = new Set(["span", "p", "h1", "h2", "h3", "h4", "h5", "h6", "label", "strong", "b", "em", "i", "small", "code"]);
const INLINE_SPAN_TAGS = new Set(["span", "strong", "b", "em", "i", "small", "code", "br"]);
const HEADING_SIZE: Record<string, number> = { h1: 32, h2: 24, h3: 20, h4: 18, h5: 16, h6: 14, small: 12 };
const NAMED_COLORS: Record<string, string> = {
  black: "#000000", white: "#ffffff", transparent: "#00000000", gray: "#808080", grey: "#808080", silver: "#c0c0c0",
  red: "#ff0000", green: "#008000", blue: "#0000ff", yellow: "#ffff00", orange: "#ffa500", purple: "#800080",
  pink: "#ffc0cb", cyan: "#00ffff", teal: "#008080", navy: "#000080", indigo: "#4b0082",
};
const MAIN_AXIS: Record<string, string> = {
  "flex-start": "Start", start: "Start", center: "Center", "flex-end": "End", end: "End",
  "space-between": "SpaceBetween", "space-around": "SpaceAround", "space-evenly": "SpaceEvenly",
};
const CROSS_AXIS = {
  Column: { "flex-start": "HorizontalAlign.Start", start: "HorizontalAlign.Start", center: "HorizontalAlign.Center", "flex-end": "HorizontalAlign.End", end: "HorizontalAlign.End" },
  Row: { "flex-start": "VerticalAlign.Top", start: "VerticalAlign.Top", center: "VerticalAlign.Center", "flex-end": "VerticalAlign.Bottom", end: "VerticalAlign.Bottom" },
} as const;
const ITEM_ALIGN: Record<string, string> = {
  "flex-start": "Start", start: "Start", center: "Center", "flex-end": "End", end: "End", stretch: "Stretch", baseline: "Baseline", auto: "Auto",
};
const SCROLL_OUTER_MODS = /^\.(?:width|height|constraintSize|margin|layoutWeight|flexShrink|flexBasis|alignSelf|position|zIndex|aspectRatio)\(/;

const quoted = (value: string) => JSON.stringify(value).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
const compactText = (value: string) => value.replace(/\s+/g, " ").trim();

function length(value: string, percent = false): string {
  const v = value.trim().toLowerCase();
  if (percent && /^\d+(?:\.\d+)?%$/.test(v)) return quoted(v);
  const rem = /^(?:\d+(?:\.\d+)?|\.\d+)(?:rem|em)$/.exec(v);
  if (rem) {
    const num = Number.parseFloat(v) * 16;
    invariant(num <= 16384, "INVALID_INPUT", "Design length is outside the supported range", { value });
    return String(num);
  }
  invariant(/^(?:0|(?:\d+(?:\.\d+)?|\.\d+)(?:px|vp)?)$/.test(v),
    "CAPABILITY_UNAVAILABLE", "Use nonnegative px/vp/rem lengths or percentages where supported", { value });
  const number = Number.parseFloat(v);
  invariant(number <= 16384, "INVALID_INPUT", "Design length is outside the supported range", { value });
  return String(number);
}

function signedLength(value: string): string {
  const v = value.trim();
  return v.startsWith("-") ? "-" + length(v.slice(1)) : length(v);
}

function color(value: string): string {
  const v = value.trim().toLowerCase();
  const hex = Object.hasOwn(NAMED_COLORS, v) ? NAMED_COLORS[v]! : v;
  if (/^#[\da-f]{3}$/.test(hex)) return quoted("#" + [...hex.slice(1)].map((c) => c + c).join(""));
  if (/^#[\da-f]{4}$/.test(hex)) {
    const [r, g, b, a] = [...hex.slice(1)].map((c) => c + c);
    return quoted(`#${a}${r}${g}${b}`);
  }
  if (/^#[\da-f]{8}$/.test(hex) && v !== "transparent") return quoted("#" + hex.slice(7) + hex.slice(1, 7));
  if (/^#[\da-f]{6}$/.test(hex) || hex === "#00000000") return quoted(hex);
  const rgb = /^rgba?\(\s*([^)]+)\s*\)$/.exec(v);
  if (rgb) {
    const body = rgb[1]!.replace("/", ",");
    const parts = (body.includes(",") ? body.split(",") : body.split(/\s+/)).map((s) => s.trim()).filter(Boolean);
    invariant(parts.length === 3 || parts.length === 4, "CAPABILITY_UNAVAILABLE", "Unsupported rgb/rgba color syntax", { color: value });
    const chan = (raw: string) => {
      const n = raw.endsWith("%") ? Math.round(Number.parseFloat(raw) * 2.55) : Math.round(Number.parseFloat(raw));
      invariant(Number.isFinite(n) && n >= 0 && n <= 255, "INVALID_INPUT", "RGB channel out of 0..255 range", { color: value });
      return n.toString(16).padStart(2, "0");
    };
    const r = chan(parts[0]!), g = chan(parts[1]!), b = chan(parts[2]!);
    if (parts.length === 4) {
      const rawA = parts[3]!.endsWith("%") ? Number.parseFloat(parts[3]!) / 100 : Number.parseFloat(parts[3]!);
      invariant(Number.isFinite(rawA) && rawA >= 0 && rawA <= 1, "INVALID_INPUT", "Alpha out of 0..1 range", { color: value });
      return quoted(`#${Math.round(rawA * 255).toString(16).padStart(2, "0")}${r}${g}${b}`);
    }
    return quoted(`#${r}${g}${b}`);
  }
  throw invariant(false, "CAPABILITY_UNAVAILABLE", "Use a supported color (hex, rgb/rgba or named color)", { color: value });
}

function splitCssArgs(raw: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (c === "(") depth++;
    else if (c === ")" && depth > 0) depth--;
    else if (depth === 0 && /\s/.test(c)) {
      if (i > start) out.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  if (start < raw.length) out.push(raw.slice(start));
  return out;
}

function splitCommaTop(raw: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (c === "(") depth++;
    else if (c === ")" && depth > 0) depth--;
    else if (depth === 0 && c === ",") { out.push(raw.slice(start, i).trim()); start = i + 1; }
  }
  out.push(raw.slice(start).trim());
  return out.filter(Boolean);
}

function css(style: string | undefined) {
  const entries = new Map<string, string>();
  if (!style) return entries;
  let depth = 0, quote = "", start = 0;
  const decls: string[] = [];
  for (let i = 0; i < style.length; i++) {
    const c = style[i]!;
    if (quote) { if (c === "\\") i++; else if (c === quote) quote = ""; continue; }
    if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && depth > 0) depth--;
    else if (depth === 0 && c === ";") { decls.push(style.slice(start, i)); start = i + 1; }
  }
  decls.push(style.slice(start));
  for (const declaration of decls.map((entry) => entry.trim()).filter(Boolean)) {
    const colon = declaration.indexOf(":");
    invariant(colon > 0, "INVALID_INPUT", "Invalid inline CSS declaration", { declaration });
    const key = declaration.slice(0, colon).trim().toLowerCase();
    const val = declaration.slice(colon + 1).trim();
    invariant(/^[a-z-]+$/.test(key) && val.length > 0, "INVALID_INPUT", "Invalid inline CSS declaration", { declaration });
    entries.set(key, val);
  }
  return entries;
}

function boxEdges(cut: (k: string) => string | undefined, base: string): string | undefined {
  const shorthand = cut(base);
  let top: string | undefined, right: string | undefined, bottom: string | undefined, left: string | undefined;
  if (shorthand !== undefined) {
    const parts = splitCssArgs(shorthand);
    invariant(parts.length >= 1 && parts.length <= 4, "CAPABILITY_UNAVAILABLE", `Unsupported ${base} shorthand`, { value: shorthand });
    if (parts.length === 1) return length(parts[0]!);
    if (parts.length === 2) [top, right, bottom, left] = [parts[0], parts[1], parts[0], parts[1]];
    else if (parts.length === 3) [top, right, bottom, left] = [parts[0], parts[1], parts[2], parts[1]];
    else [top, right, bottom, left] = parts;
  }
  const t = cut(`${base}-top`) ?? top, r = cut(`${base}-right`) ?? right, b = cut(`${base}-bottom`) ?? bottom, l = cut(`${base}-left`) ?? left;
  const entries = [["top", t], ["right", r], ["bottom", b], ["left", l]].filter(([, v]) => v !== undefined);
  if (!entries.length) return undefined;
  return "{ " + entries.map(([k, v]) => `${k}: ${length(v!)}`).join(", ") + " }";
}

function cornerRadii(cut: (k: string) => string | undefined): string | undefined {
  const shorthand = cut("border-radius");
  let tl: string | undefined, tr: string | undefined, br: string | undefined, bl: string | undefined;
  if (shorthand !== undefined) {
    const parts = splitCssArgs(shorthand);
    invariant(parts.length >= 1 && parts.length <= 4, "CAPABILITY_UNAVAILABLE", "Unsupported border-radius shorthand", { value: shorthand });
    if (parts.length === 1) { tl = tr = br = bl = parts[0]; }
    else if (parts.length === 2) { [tl, tr, br, bl] = [parts[0], parts[1], parts[0], parts[1]]; }
    else if (parts.length === 3) { [tl, tr, br, bl] = [parts[0], parts[1], parts[2], parts[1]]; }
    else [tl, tr, br, bl] = parts;
  }
  tl = cut("border-top-left-radius") ?? tl;
  tr = cut("border-top-right-radius") ?? tr;
  br = cut("border-bottom-right-radius") ?? br;
  bl = cut("border-bottom-left-radius") ?? bl;
  const present = [tl, tr, br, bl];
  if (present.every((v) => v === undefined)) return undefined;
  if (present.every((v) => v !== undefined && v === tl)) return length(tl!);
  const fields = [["topLeft", tl], ["topRight", tr], ["bottomRight", br], ["bottomLeft", bl]].filter(([, v]) => v !== undefined);
  return "{ " + fields.map(([k, v]) => `${k}: ${length(v!)}`).join(", ") + " }";
}

function parseBorderSide(raw: string): { width?: string; style?: string; color?: string } {
  const v = raw.trim().toLowerCase();
  if (v === "none" || v === "0") return { width: "0" };
  const parts = splitCssArgs(raw);
  const res: { width?: string; style?: string; color?: string } = {};
  for (const part of parts) {
    const low = part.toLowerCase();
    if (["solid", "dashed", "dotted"].includes(low)) res.style = low === "solid" ? "BorderStyle.Solid" : low === "dashed" ? "BorderStyle.Dashed" : "BorderStyle.Dotted";
    else if (low === "none") res.width = "0";
    else if (/^(?:0|(?:\d+(?:\.\d+)?|\.\d+)(?:px|vp|rem|em)?)$/.test(low)) res.width = length(part);
    else res.color = color(part);
  }
  return res;
}

function parseBorder(cut: (k: string) => string | undefined): string | undefined {
  const base = cut("border");
  const wAll = cut("border-width"), cAll = cut("border-color"), sAll = cut("border-style");
  const edges = ["top", "right", "bottom", "left"].map((e) => [e, cut(`border-${e}`)] as const);
  const hasEdge = edges.some(([, v]) => v !== undefined);
  if (base === undefined && !wAll && !cAll && !sAll && !hasEdge) return undefined;
  const parsedBase = base !== undefined ? parseBorderSide(base) : {};
  if (wAll !== undefined) parsedBase.width = length(wAll);
  if (cAll !== undefined) parsedBase.color = color(cAll);
  if (sAll !== undefined) parsedBase.style = parseBorderSide(sAll).style;
  if (!hasEdge) {
    const fields = [
      parsedBase.width !== undefined ? `width: ${parsedBase.width}` : undefined,
      parsedBase.color !== undefined ? `color: ${parsedBase.color}` : undefined,
      parsedBase.style !== undefined ? `style: ${parsedBase.style}` : undefined,
    ].filter(Boolean);
    return fields.length ? `{ ${fields.join(", ")} }` : undefined;
  }
  const widths: string[] = [], colors: string[] = [], styles: string[] = [];
  for (const [edge, val] of edges) {
    const side = val !== undefined ? parseBorderSide(val) : parsedBase;
    if (side.width !== undefined) widths.push(`${edge}: ${side.width}`);
    if (side.color !== undefined) colors.push(`${edge}: ${side.color}`);
    if (side.style !== undefined) styles.push(`${edge}: ${side.style}`);
  }
  const fields: string[] = [];
  if (widths.length) fields.push(`width: { ${widths.join(", ")} }`);
  if (colors.length) fields.push(`color: { ${colors.join(", ")} }`);
  if (styles.length) fields.push(`style: { ${styles.join(", ")} }`);
  return fields.length ? `{ ${fields.join(", ")} }` : undefined;
}

function parseLinearGradient(raw: string): string {
  const m = /^linear-gradient\(([\s\S]+)\)$/i.exec(raw.trim());
  invariant(m, "CAPABILITY_UNAVAILABLE", "Unsupported background image; only linear-gradient() is supported", { value: raw });
  const args = splitCommaTop(m[1]!);
  invariant(args.length >= 2, "INVALID_INPUT", "linear-gradient requires at least 2 color stops", { value: raw });
  const dirMap: Record<string, number> = {
    "to top": 0, "to top right": 45, "to right top": 45, "to right": 90,
    "to bottom right": 135, "to right bottom": 135, "to bottom": 180,
    "to bottom left": 225, "to left bottom": 225, "to left": 270,
    "to top left": 315, "to left top": 315,
  };
  let angle = 180;
  let stopStart = 0;
  const first = args[0]!.toLowerCase().replace(/\s+/g, " ");
  if (Object.hasOwn(dirMap, first)) { angle = dirMap[first]!; stopStart = 1; }
  else if (/^-?\d+(?:\.\d+)?deg$/.test(first)) { angle = Number.parseFloat(first); stopStart = 1; }
  const stops = args.slice(stopStart);
  invariant(stops.length >= 2, "INVALID_INPUT", "linear-gradient needs at least 2 color stops", { value: raw });
  const parsed = stops.map((stop, idx) => {
    const parts = splitCssArgs(stop);
    invariant(parts.length === 1 || parts.length === 2, "CAPABILITY_UNAVAILABLE", "Unsupported gradient color stop", { stop });
    const c = color(parts[0]!);
    let pos = idx / (stops.length - 1);
    if (parts[1]) {
      invariant(/^\d+(?:\.\d+)?%$/.test(parts[1]), "CAPABILITY_UNAVAILABLE", "Gradient stop offset must be a percentage", { stop });
      pos = Math.min(1, Math.max(0, Number.parseFloat(parts[1]) / 100));
    }
    return `[${c}, ${Number(pos.toFixed(4))}]`;
  });
  return `{ angle: ${angle}, colors: [${parsed.join(", ")}] }`;
}

function parseBoxShadow(raw: string): string {
  const v = raw.trim();
  invariant(v.toLowerCase() !== "none", "CAPABILITY_UNAVAILABLE", "Use explicit shadow lengths");
  invariant(!/\binset\b/i.test(v) && splitCommaTop(v).length === 1, "CAPABILITY_UNAVAILABLE", "Multiple or inset box-shadow values are unsupported", { value: raw });
  const parts = splitCssArgs(v);
  const lengths: string[] = [];
  let shadowColor: string | undefined;
  for (const part of parts) {
    if (/^-?(?:0|(?:\d+(?:\.\d+)?|\.\d+)(?:px|vp|rem|em)?)$/i.test(part)) lengths.push(part);
    else { invariant(shadowColor === undefined, "CAPABILITY_UNAVAILABLE", "Unsupported box-shadow syntax", { value: raw }); shadowColor = color(part); }
  }
  invariant(lengths.length >= 2 && lengths.length <= 4, "CAPABILITY_UNAVAILABLE", "box-shadow requires offsetX and offsetY", { value: raw });
  const offsetX = signedLength(lengths[0]!), offsetY = signedLength(lengths[1]!), radius = lengths[2] ? length(lengths[2]) : "0";
  return `{ radius: ${radius}, offsetX: ${offsetX}, offsetY: ${offsetY}${shadowColor ? `, color: ${shadowColor}` : ""} }`;
}

function gridTemplate(raw: string): string {
  const rep = /^repeat\(\s*(\d+)\s*,\s*([^)]+)\s*\)$/i.exec(raw.trim());
  if (rep) {
    const count = Number.parseInt(rep[1]!, 10);
    invariant(count >= 1 && count <= 24, "INVALID_INPUT", "Grid repeat count must be 1..24");
    return quoted(Array(count).fill(rep[2]!.trim()).join(" "));
  }
  const tracks = splitCssArgs(raw.trim()).map((t) => /^\d+(?:\.\d+)?(?:fr|px|vp|%)$/i.test(t) ? t.replace(/px$/i, "vp") : (() => { throw invariant(false, "CAPABILITY_UNAVAILABLE", "Unsupported grid-template-columns track", { track: t }); })());
  return quoted(tracks.join(" "));
}

function isPlainInlineRich(children: (Element | string)[]): boolean {
  return children.some((c) => typeof c !== "string" && INLINE_SPAN_TAGS.has(c.tag))
    && children.every((c) => typeof c === "string" || INLINE_SPAN_TAGS.has(c.tag));
}

export function arkuiPage(root: Element, page: string, media: (source: string, inlineSvg?: string) => string) {
  let nodes = 0;
  let needsMetrics = false;

  const renderSpan = (node: Element | string, depth: number): string => {
    const indent = "  ".repeat(depth + 2);
    if (typeof node === "string") {
      const text = compactText(node);
      return text ? indent + `Span(${quoted(text)})` : "";
    }
    if (node.tag === "br") return indent + `Span(${quoted("\n")})`;
    invariant(node.children.every((c) => typeof c === "string" || c.tag === "br"), "CAPABILITY_UNAVAILABLE", "Nested inline elements inside rich text are unsupported", { tag: node.tag });
    const text = node.children.map((c) => (typeof c === "string" ? c : "\n")).join("");
    const style = css(node.attrs.style);
    if (node.tag === "strong" || node.tag === "b") { if (!style.has("font-weight")) style.set("font-weight", "bold"); }
    if (node.tag === "em" || node.tag === "i") { if (!style.has("font-style")) style.set("font-style", "italic"); }
    if (node.tag === "small") { if (!style.has("font-size")) style.set("font-size", "12"); }
    const mods: string[] = [];
    const cut = (k: string) => { const v = style.get(k); style.delete(k); return v; };
    const fg = cut("color"), fs = cut("font-size"), fw = cut("font-weight"), fst = cut("font-style"), ls = cut("letter-spacing"), dec = cut("text-decoration");
    cut("white-space");
    if (fg !== undefined) mods.push(`.fontColor(${color(fg)})`);
    if (fs !== undefined) mods.push(`.fontSize(${length(fs)})`);
    if (fw !== undefined) {
      invariant(fw === "normal" || fw === "bold" || /^[1-9]00$/.test(fw), "CAPABILITY_UNAVAILABLE", "Unsupported font-weight", { weight: fw });
      mods.push(`.fontWeight(${fw === "normal" ? "FontWeight.Normal" : fw === "bold" ? "FontWeight.Bold" : fw})`);
    }
    if (fst !== undefined) {
      invariant(["normal", "italic"].includes(fst), "CAPABILITY_UNAVAILABLE", "Unsupported font-style", { value: fst });
      mods.push(`.fontStyle(FontStyle.${fst === "italic" ? "Italic" : "Normal"})`);
    }
    if (ls !== undefined) mods.push(`.letterSpacing(${length(ls)})`);
    if (dec !== undefined) {
      const d = dec.toLowerCase().split(/\s+/)[0]!;
      invariant(["none", "underline", "line-through"].includes(d), "CAPABILITY_UNAVAILABLE", "Unsupported text-decoration", { value: dec });
      mods.push(`.decoration({ type: TextDecorationType.${d === "underline" ? "Underline" : d === "line-through" ? "LineThrough" : "None"} })`);
    }
    invariant(!style.size, "CAPABILITY_UNAVAILABLE", "Unsupported CSS property on inline Span", { tag: node.tag, properties: [...style.keys()] });
    return indent + `Span(${quoted(compactText(text))})` + mods.join("");
  };

  const render = (node: Element | string, depth: number, inGrid = false): string => {
    invariant(++nodes <= 500 && depth <= 32, "INVALID_INPUT", "Design exceeds 500 components or 32 levels");
    const indent = "  ".repeat(depth + 2);
    if (typeof node === "string") return indent + `Text(${quoted(compactText(node))})`;

    const { tag, attrs, children } = node;
    const style = css(attrs.style);
    const allowedAttrs = tag === "img" ? ["src", "alt", "width", "height"]
      : tag === "input" ? ["type", "value", "placeholder", "name", "checked", "disabled", "maxlength", "aria-label"]
      : tag === "textarea" ? ["value", "placeholder", "disabled", "maxlength", "aria-label"]
      : tag === "button" ? ["type", "disabled", "aria-label"]
      : tag === "progress" ? ["value", "max"]
      : tag === "a" ? ["href", "aria-label"]
      : ["aria-label", "title"];
    for (const name of Object.keys(attrs))
      invariant(["style", "id"].includes(name) || allowedAttrs.includes(name),
        "CAPABILITY_UNAVAILABLE", "Unsupported design attribute", { tag, attribute: name });

    if (tag === "img") for (const key of ["width", "height"])
      if (attrs[key] !== undefined && !style.has(key)) style.set(key, attrs[key]!);

    const cut = (key: string) => { const value = style.get(key); style.delete(key); return value; };
    cut("box-sizing");
    if (["ul", "ol", "li"].includes(tag)) { cut("list-style"); cut("list-style-type"); }

    const mods: string[] = [];
    let content: string;
    let scrollDir: string | undefined;

    // Normalize <a>: text/inline-only link acts as label; container link acts as container.
    const isTextLink = tag === "a" && !style.has("display") && children.every((c) => typeof c === "string" || INLINE_SPAN_TAGS.has(c.tag));
    const isRichButton = tag === "button" && children.some((c) => typeof c !== "string");
    const isContainer = (CONTAINERS.has(tag) && !isTextLink) || isRichButton;

    const display = cut("display"), direction = cut("flex-direction"), gap = cut("gap"), rowGap = cut("row-gap"), colGap = cut("column-gap");
    const align = cut("align-items"), justify = cut("justify-content"), wrap = cut("flex-wrap"), alignContent = cut("align-content");
    const gridCols = cut("grid-template-columns");

    if (isContainer) {
      invariant(display === undefined || ["block", "flex", "inline-flex", "grid", "stack"].includes(display),
        "CAPABILITY_UNAVAILABLE", "Unsupported layout display", { display });
      const isFlex = display === "flex" || display === "inline-flex";
      invariant(direction === undefined || isFlex && ["row", "column", "row-reverse", "column-reverse"].includes(direction),
        "CAPABILITY_UNAVAILABLE", "Unsupported flex direction", { direction });
      invariant((!align && !justify && !alignContent) || isFlex || display === "grid",
        "CAPABILITY_UNAVAILABLE", "Axis alignment requires flex or grid display");
      invariant(wrap === undefined || isFlex && ["nowrap", "wrap"].includes(wrap), "CAPABILITY_UNAVAILABLE", "Unsupported flex-wrap");

      const useful = children.filter((child) => typeof child !== "string" || compactText(child));
      const overflow = cut("overflow"), overflowX = cut("overflow-x"), overflowY = cut("overflow-y");
      const scrollY = overflowY === "auto" || overflowY === "scroll" || overflow === "auto" || overflow === "scroll";
      const scrollX = overflowX === "auto" || overflowX === "scroll";
      if (scrollY || scrollX) scrollDir = scrollX && !scrollY ? "ScrollDirection.Horizontal" : "ScrollDirection.Vertical";
      else if (overflow !== undefined) {
        invariant(overflow === "hidden", "CAPABILITY_UNAVAILABLE", "Unsupported overflow setting", { overflow });
        mods.push(".clip(true)");
      }
      if (overflowX && overflowX !== "auto" && overflowX !== "scroll") invariant(overflowX === "hidden", "CAPABILITY_UNAVAILABLE", "Unsupported overflow-x", { overflowX });
      if (overflowY && overflowY !== "auto" && overflowY !== "scroll") invariant(overflowY === "hidden", "CAPABILITY_UNAVAILABLE", "Unsupported overflow-y", { overflowY });

      const innerDepth = (scrollDir ? depth + 1 : depth) + (isRichButton ? 1 : 0);
      const innerIndent = "  ".repeat(innerDepth + 2);

      if (display === "grid") {
        invariant(gridCols, "CAPABILITY_UNAVAILABLE", "display: grid requires grid-template-columns");
        const cGap = colGap ?? gap, rGap = rowGap ?? gap;
        const gridMods = [`.columnsTemplate(${gridTemplate(gridCols)})`];
        if (cGap !== undefined) gridMods.push(`.columnsGap(${length(cGap)})`);
        if (rGap !== undefined) gridMods.push(`.rowsGap(${length(rGap)})`);
        const body = useful.map((child) => render(child, innerDepth + 1, true)).join("\n");
        const call = useful.length ? `Grid() {\n${body}\n${innerIndent}}` : "Grid()";
        content = call + gridMods.join("");
      } else {
        const isReverse = direction === "row-reverse" || direction === "column-reverse";
        const kind = display === "stack" ? "Stack" : isFlex && direction !== "column" && direction !== "column-reverse" ? "Row" : "Column";
        invariant((gap === undefined && rowGap === undefined && colGap === undefined) || kind !== "Stack",
          "CAPABILITY_UNAVAILABLE", "Stack does not support gap");
        const useFlexComp = wrap === "wrap" || isReverse || align === "stretch" || align === "baseline";
        const effectiveGap = gap ?? (kind === "Row" ? colGap : rowGap);
        let args = kind === "Stack" ? "{ alignContent: Alignment.TopStart }" : effectiveGap === undefined ? "" : `{ space: ${length(effectiveGap)} }`;
        if (useFlexComp) {
          const dirEnum = direction === "column" ? "Column" : direction === "column-reverse" ? "ColumnReverse" : direction === "row-reverse" ? "RowReverse" : "Row";
          const alignKey = align ?? "stretch", main = justify ?? "flex-start";
          invariant(Object.hasOwn(ITEM_ALIGN, alignKey) && Object.hasOwn(MAIN_AXIS, main) && (alignContent === undefined || Object.hasOwn(MAIN_AXIS, alignContent)),
            "CAPABILITY_UNAVAILABLE", "Unsupported Flex alignment");
          const options = [
            ...(wrap === "wrap" ? ["wrap: FlexWrap.Wrap"] : []),
            `direction: FlexDirection.${dirEnum}`,
            `alignItems: ItemAlign.${ITEM_ALIGN[alignKey]}`,
            `justifyContent: FlexAlign.${MAIN_AXIS[main]}`,
          ];
          if (alignContent) options.push(`alignContent: FlexAlign.${MAIN_AXIS[alignContent]}`);
          const mainG = kind === "Row" ? (colGap ?? gap) : (rowGap ?? gap);
          const crossG = kind === "Row" ? (rowGap ?? gap) : (colGap ?? gap);
          if (mainG !== undefined || crossG !== undefined) {
            needsMetrics = true;
            const spaceFields: string[] = [];
            if (mainG !== undefined) spaceFields.push(`main: LengthMetrics.vp(${length(mainG)})`);
            if (crossG !== undefined) spaceFields.push(`cross: LengthMetrics.vp(${length(crossG)})`);
            options.push(`space: { ${spaceFields.join(", ")} }`);
          }
          args = `{ ${options.join(", ")} }`;
        } else if (kind !== "Stack") {
          const cross = align ?? "flex-start";
          invariant(Object.hasOwn(CROSS_AXIS[kind], cross), "CAPABILITY_UNAVAILABLE", "Unsupported cross-axis alignment", { align });
          mods.push(`.alignItems(${CROSS_AXIS[kind][cross as keyof typeof CROSS_AXIS.Row]})`);
          if (justify) {
            invariant(Object.hasOwn(MAIN_AXIS, justify), "CAPABILITY_UNAVAILABLE", "Unsupported main-axis alignment", { justify });
            mods.push(`.justifyContent(FlexAlign.${MAIN_AXIS[justify]})`);
          }
        }
        const call = `${useFlexComp ? "Flex" : kind}(${args})`;
        const rendered = useful.map((child) => render(child, innerDepth + 1)).join("\n");
        content = useful.length ? `${call} {\n${rendered}\n${innerIndent}}` : call;
      }
      if (isRichButton) {
        const innerModStr = mods.filter((m) => !SCROLL_OUTER_MODS.test(m)).join("");
        const keptMods = mods.filter((m) => SCROLL_OUTER_MODS.test(m));
        mods.length = 0;
        mods.push(...keptMods);
        if (attrs.disabled !== undefined) mods.push(".enabled(false)");
        content = `Button({ type: ButtonType.Normal }) {\n${"  ".repeat(depth + 3)}${content}${innerModStr}\n${indent}}`;
      }
      if (depth === 0 && !style.has("width")) style.set("width", "100%");
    } else if (LABELS.has(tag) || tag === "button" || isTextLink) {
      invariant(display === undefined && direction === undefined && gap === undefined, "CAPABILITY_UNAVAILABLE", "Layout declarations require a container", { tag });
      const whitespace = cut("white-space");
      invariant(whitespace === undefined || ["normal", "nowrap", "pre-wrap"].includes(whitespace), "CAPABILITY_UNAVAILABLE", "Unsupported white-space setting", { whitespace });
      if (tag === "button") {
        invariant(children.every((c) => typeof c === "string"), "CAPABILITY_UNAVAILABLE", "Unsupported child in button");
        content = `Button(${quoted(whitespace === "pre-wrap" ? children.join("") : compactText(children.join("")))})`;
        if (attrs.disabled !== undefined) mods.push(".enabled(false)");
      } else if (isPlainInlineRich(children)) {
        const spans = children.map((c) => renderSpan(c, depth + 1)).filter(Boolean).join("\n");
        content = spans ? `Text() {\n${spans}\n${indent}}` : `Text("")`;
      } else {
        invariant(children.every((child) => typeof child === "string" || child.tag === "br"), "CAPABILITY_UNAVAILABLE", "Use plain text or inline text tags in labels", { tag });
        const rawText = children.map((c) => (typeof c === "string" ? c : "\n")).join("");
        content = `Text(${quoted(whitespace === "pre-wrap" ? rawText : compactText(rawText))})`;
      }
      if (whitespace === "nowrap" && !style.has("-webkit-line-clamp")) mods.push(".maxLines(1)");
      const size = HEADING_SIZE[tag];
      if (size && !style.has("font-size")) style.set("font-size", String(size));
      if (["h1", "h2", "h3", "h4", "h5", "h6", "strong", "b"].includes(tag) && !style.has("font-weight")) style.set("font-weight", "bold");
      if ((tag === "em" || tag === "i") && !style.has("font-style")) style.set("font-style", "italic");
    } else if (tag === "img") {
      invariant((attrs.src || node.inlineSvg) && !children.length && display === undefined && direction === undefined && gap === undefined,
        "INVALID_INPUT", "Image needs src and no children");
      content = `Image($r('app.media.${media(attrs.src ?? "", node.inlineSvg)}'))`;
      const alt = attrs.alt ?? attrs["aria-label"];
      if (alt) mods.push(`.accessibilityText(${quoted(alt)})`);
      const fit = cut("object-fit");
      if (fit !== undefined) {
        const fitMap: Record<string, string> = { contain: "Contain", cover: "Cover", fill: "Fill", none: "None", "scale-down": "ScaleDown" };
        invariant(Object.hasOwn(fitMap, fit), "CAPABILITY_UNAVAILABLE", "Unsupported object-fit", { fit });
        mods.push(`.objectFit(ImageFit.${fitMap[fit]})`);
      }
    } else if (tag === "input") {
      const kind = (attrs.type ?? "text").toLowerCase();
      if (kind === "checkbox") {
        content = "Checkbox()";
        if (attrs.checked !== undefined) mods.push(".select(true)");
      } else if (kind === "radio") {
        content = `Radio({ value: ${quoted(attrs.value ?? attrs.id ?? "radio")}, group: ${quoted(attrs.name ?? "group")} })`;
        if (attrs.checked !== undefined) mods.push(".checked(true)");
      } else if (kind === "search") {
        const args = [attrs.value !== undefined ? `value: ${quoted(attrs.value)}` : undefined, attrs.placeholder !== undefined ? `placeholder: ${quoted(attrs.placeholder)}` : undefined].filter(Boolean);
        content = `Search(${args.length ? `{ ${args.join(", ")} }` : ""})`;
      } else {
        const typeMap: Record<string, string> = { text: "Normal", password: "Password", number: "Number", email: "Email", tel: "PhoneNumber" };
        invariant(Object.hasOwn(typeMap, kind), "CAPABILITY_UNAVAILABLE", "Unsupported input type", { type: kind });
        const args = [attrs.value !== undefined ? `text: ${quoted(attrs.value)}` : undefined, attrs.placeholder !== undefined ? `placeholder: ${quoted(attrs.placeholder)}` : undefined].filter(Boolean);
        content = `TextInput(${args.length ? `{ ${args.join(", ")} }` : ""})`;
        if (kind !== "text") mods.push(`.type(InputType.${typeMap[kind]})`);
        if (attrs.maxlength !== undefined && /^\d+$/.test(attrs.maxlength)) mods.push(`.maxLength(${Number(attrs.maxlength)})`);
      }
      if (attrs.disabled !== undefined) mods.push(".enabled(false)");
    } else if (tag === "textarea") {
      const textVal = attrs.value ?? (children.every((c) => typeof c === "string") ? children.join("") : "");
      const args = [textVal ? `text: ${quoted(textVal)}` : undefined, attrs.placeholder !== undefined ? `placeholder: ${quoted(attrs.placeholder)}` : undefined].filter(Boolean);
      content = `TextArea(${args.length ? `{ ${args.join(", ")} }` : ""})`;
      if (attrs.disabled !== undefined) mods.push(".enabled(false)");
    } else if (tag === "hr") {
      content = "Divider()";
      const borderTop = cut("border-top");
      const bg = cut("background-color"), col = cut("color"), h = cut("height");
      const parsed = borderTop ? parseBorderSide(borderTop) : undefined;
      const divColor = parsed?.color ?? (bg ? color(bg) : col ? color(col) : undefined);
      const divWidth = parsed?.width ?? (h ? length(h) : undefined);
      if (divColor) mods.push(`.color(${divColor})`);
      if (divWidth) mods.push(`.strokeWidth(${divWidth})`);
    } else if (tag === "progress") {
      const value = Number(attrs.value ?? 0), total = Number(attrs.max ?? 100);
      invariant(Number.isFinite(value) && Number.isFinite(total) && total > 0, "INVALID_INPUT", "Invalid <progress> value or max");
      content = `Progress({ value: ${value}, total: ${total} })`;
    } else {
      throw invariant(false, "CAPABILITY_UNAVAILABLE", "Unsupported design tag", { tag });
    }

    // Box dimensions & spacing
    for (const [prop, method, percent] of [["width", "width", true], ["height", "height", true]] as const) {
      const v = cut(prop);
      if (v !== undefined) mods.push(`.${method}(${length(v, percent)})`);
    }
    const minW = cut("min-width"), maxW = cut("max-width"), minH = cut("min-height"), maxH = cut("max-height");
    if (minW || maxW || minH || maxH) {
      const fields = [["minWidth", minW], ["maxWidth", maxW], ["minHeight", minH], ["maxHeight", maxH]]
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}: ${length(v!, true)}`);
      mods.push(`.constraintSize({ ${fields.join(", ")} })`);
    }
    const aspect = cut("aspect-ratio");
    if (aspect !== undefined) {
      const ratio = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(aspect);
      const val = ratio ? Number(ratio[1]) / Number(ratio[2]) : Number(aspect);
      invariant(Number.isFinite(val) && val > 0, "INVALID_INPUT", "Invalid aspect-ratio", { aspect });
      mods.push(`.aspectRatio(${Number(val.toFixed(4))})`);
    }

    const pad = boxEdges(cut, "padding");
    if (pad !== undefined) mods.push(`.padding(${pad})`);
    const mar = boxEdges(cut, "margin");
    if (mar !== undefined) mods.push(`.margin(${mar})`);

    // Flex item props (safe on any element)
    const flexVal = cut("flex"), flexGrow = cut("flex-grow"), flexShrink = cut("flex-shrink"), flexBasis = cut("flex-basis"), alignSelf = cut("align-self");
    if (flexVal !== undefined) {
      const low = flexVal.trim().toLowerCase();
      if (low === "none") { mods.push(".flexShrink(0)"); }
      else if (low === "auto") { mods.push(".flexGrow(1)"); }
      else {
        const parts = splitCssArgs(low);
        const grow = Number(parts[0]);
        invariant(Number.isFinite(grow) && grow >= 0, "CAPABILITY_UNAVAILABLE", "Unsupported flex shorthand", { flex: flexVal });
        if (grow > 0) mods.push(`.layoutWeight(${grow})`);
        if (parts[1] !== undefined && Number.isFinite(Number(parts[1]))) mods.push(`.flexShrink(${Number(parts[1])})`);
        if (parts[2] !== undefined && parts[2] !== "auto") mods.push(`.flexBasis(${parts[2] === "0" ? "0" : length(parts[2], true)})`);
      }
    }
    if (flexGrow !== undefined) {
      const g = Number(flexGrow);
      invariant(Number.isFinite(g) && g >= 0, "INVALID_INPUT", "Invalid flex-grow", { flexGrow });
      mods.push(`.layoutWeight(${g})`);
    }
    if (flexShrink !== undefined) {
      const s = Number(flexShrink);
      invariant(Number.isFinite(s) && s >= 0, "INVALID_INPUT", "Invalid flex-shrink", { flexShrink });
      mods.push(`.flexShrink(${s})`);
    }
    if (flexBasis !== undefined && flexBasis !== "auto") mods.push(`.flexBasis(${length(flexBasis, true)})`);
    if (alignSelf !== undefined) {
      invariant(Object.hasOwn(ITEM_ALIGN, alignSelf), "CAPABILITY_UNAVAILABLE", "Unsupported align-self", { alignSelf });
      mods.push(`.alignSelf(ItemAlign.${ITEM_ALIGN[alignSelf]})`);
    }

    // Visual decorations
    const radii = cornerRadii(cut);
    if (radii !== undefined) mods.push(`.borderRadius(${radii})`);
    const borderSpec = parseBorder(cut);
    if (borderSpec !== undefined) mods.push(`.border(${borderSpec})`);
    const bg = cut("background"), bgColor = cut("background-color"), bgImg = cut("background-image");
    const gradient = bgImg ?? (bg && /linear-gradient\(/i.test(bg) ? bg : undefined);
    if (gradient !== undefined) mods.push(`.linearGradient(${parseLinearGradient(gradient)})`);
    else if (bgColor !== undefined) mods.push(`.backgroundColor(${color(bgColor)})`);
    else if (bg !== undefined) mods.push(`.backgroundColor(${color(bg)})`);
    const shadow = cut("box-shadow");
    if (shadow !== undefined && shadow.toLowerCase() !== "none") mods.push(`.shadow(${parseBoxShadow(shadow)})`);

    // Typography
    const textColor = cut("color"), fontSize = cut("font-size"), fontWeight = cut("font-weight");
    const lineHeight = cut("line-height"), letterSpacing = cut("letter-spacing"), fontStyle = cut("font-style");
    const textDecoration = cut("text-decoration"), textAlign = cut("text-align"), textOverflow = cut("text-overflow"), lineClamp = cut("-webkit-line-clamp");
    const isTextLike = LABELS.has(tag) || tag === "button" || isTextLink || tag === "input" || tag === "textarea";
    if ([textColor, fontSize, fontWeight, lineHeight, letterSpacing, fontStyle, textDecoration, textAlign, textOverflow, lineClamp].some((v) => v !== undefined)) {
      invariant(isTextLike, "CAPABILITY_UNAVAILABLE", "Set text styles directly on a label, input or button", { tag });
      if (textColor !== undefined) mods.push(`.fontColor(${color(textColor)})`);
      if (fontSize !== undefined) mods.push(`.fontSize(${length(fontSize)})`);
      if (fontWeight !== undefined) {
        invariant(fontWeight === "normal" || fontWeight === "bold" || /^[1-9]00$/.test(fontWeight), "CAPABILITY_UNAVAILABLE", "Unsupported font-weight", { weight: fontWeight });
        mods.push(`.fontWeight(${fontWeight === "normal" ? "FontWeight.Normal" : fontWeight === "bold" ? "FontWeight.Bold" : fontWeight})`);
      }
      if (fontStyle !== undefined) {
        invariant(["normal", "italic"].includes(fontStyle), "CAPABILITY_UNAVAILABLE", "Unsupported font-style", { fontStyle });
        mods.push(`.fontStyle(FontStyle.${fontStyle === "italic" ? "Italic" : "Normal"})`);
      }
      if (lineHeight !== undefined) {
        if (/^\d+(?:\.\d+)?$/.test(lineHeight) && fontSize !== undefined) {
          const base = Number.parseFloat(length(fontSize));
          mods.push(`.lineHeight(${Number((base * Number(lineHeight)).toFixed(2))})`);
        } else {
          mods.push(`.lineHeight(${length(lineHeight)})`);
        }
      }
      if (letterSpacing !== undefined) mods.push(`.letterSpacing(${length(letterSpacing)})`);
      if (textDecoration !== undefined) {
        const d = textDecoration.toLowerCase().split(/\s+/)[0]!;
        invariant(["none", "underline", "line-through"].includes(d), "CAPABILITY_UNAVAILABLE", "Unsupported text-decoration", { textDecoration });
        mods.push(`.decoration({ type: TextDecorationType.${d === "underline" ? "Underline" : d === "line-through" ? "LineThrough" : "None"} })`);
      }
      if (textAlign !== undefined) {
        invariant(["left", "center", "right", "justified", "justify"].includes(textAlign), "CAPABILITY_UNAVAILABLE", "Unsupported text alignment", { textAlign });
        const mode = textAlign === "justified" || textAlign === "justify" ? "JUSTIFY" : textAlign === "center" ? "Center" : textAlign.toUpperCase();
        mods.push(`.textAlign(TextAlign.${mode})`);
      }
      if (lineClamp !== undefined) {
        invariant(/^[1-9]\d*$/.test(lineClamp), "INVALID_INPUT", "Invalid -webkit-line-clamp", { lineClamp });
        mods.push(`.maxLines(${lineClamp})`);
      }
      if (textOverflow !== undefined) {
        invariant(["clip", "ellipsis"].includes(textOverflow), "CAPABILITY_UNAVAILABLE", "Unsupported text-overflow", { textOverflow });
        if (textOverflow === "ellipsis") mods.push(".textOverflow({ overflow: TextOverflow.Ellipsis })");
      }
    }

    const opacity = cut("opacity");
    if (opacity !== undefined) {
      invariant(/^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(opacity), "INVALID_INPUT", "Opacity must be between zero and one");
      mods.push(`.opacity(${Number(opacity)})`);
    }
    const position = cut("position"), left = cut("left"), top = cut("top"), right = cut("right"), bottom = cut("bottom");
    if (position !== undefined || left !== undefined || top !== undefined || right !== undefined || bottom !== undefined) {
      if (position === "relative") {
        invariant(left === undefined && top === undefined && right === undefined && bottom === undefined, "CAPABILITY_UNAVAILABLE", "Relative position offsets are unsupported");
      } else {
        invariant(position === "absolute" && (left !== undefined || right !== undefined || top !== undefined || bottom !== undefined),
          "CAPABILITY_UNAVAILABLE", "Absolute placement requires position: absolute with offset");
        const edges = [["left", left], ["top", top], ["right", right], ["bottom", bottom]]
          .filter(([, v]) => v !== undefined)
          .map(([k, v]) => `${k === "left" ? "x" : k === "top" ? "y" : k}: ${signedLength(v!)}`);
        mods.push(`.position({ ${edges.join(", ")} })`);
      }
    }
    const zIndex = cut("z-index");
    if (zIndex !== undefined) {
      invariant(/^-?\d+$/.test(zIndex), "INVALID_INPUT", "z-index must be an integer", { zIndex });
      mods.push(`.zIndex(${zIndex})`);
    }
    invariant(!style.size, "CAPABILITY_UNAVAILABLE", "Unsupported inline CSS properties", { tag, properties: [...style.keys()] });
    if (attrs.id) mods.push(`.id(${quoted(attrs.id)})`);

    let result: string;
    if (scrollDir) {
      const outerMods = mods.filter((m) => SCROLL_OUTER_MODS.test(m)).join("");
      const innerMods = mods.filter((m) => !SCROLL_OUTER_MODS.test(m)).join("");
      result = `${indent}Scroll() {\n${"  ".repeat(depth + 3)}${content}${innerMods}\n${indent}}.scrollable(${scrollDir}).scrollBar(BarState.Auto)${outerMods}`;
    } else {
      result = indent + content + mods.join("");
    }
    if (inGrid) return `${indent}GridItem() {\n${result.replace(/^/gm, "  ")}\n${indent}}`;
    return result;
  };

  invariant(root.children.length || root.tag === "img", "INVALID_INPUT", "The source has no visible markup");
  const body = render(root, 0);
  return (needsMetrics ? "import { LengthMetrics } from '@kit.ArkUI';\n\n" : "") + `@Entry\n@Component\nstruct ${page} {\n  build() {\n${body}\n  }\n}\n`;
}
