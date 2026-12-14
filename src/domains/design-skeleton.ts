import { invariant } from "../core/errors.js";
import type { MeasuredElement } from "./design-browser.js";

type ElementFact = MeasuredElement & { sourceIndex?: number };

type Facts = {
  viewport: { width: number; height: number };
  nodes: MeasuredElement[];
  systemUi: { index: number; kind: "status" | "gesture"; height: number }[];
  scrollers: { index: number; height: number; delta: number }[];
  nativeScroll?: { index: number; height: number; delta: number };
};

const sides = ["top", "right", "bottom", "left"] as const;
const round = (value: number) => Number(value.toFixed(3));
const px = (value?: string) => value?.endsWith("px") ? parseFloat(value) : 0;
const quote = (value: string) => JSON.stringify(value).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");

function edgeValues(values: (number | string)[]) {
  return "{ " + sides.map((side, index) => side + ": " + values[index]).join(", ") + " }";
}

function color(css: string | undefined) {
  const m = css?.match(/^rgba?\((\d+), (\d+), (\d+)(?:, ([\d.]+))?\)$/);
  if (!m) return undefined;
  return "#" + [Math.round(Number(m[4] ?? 1) * 255), ...m.slice(1, 4).map(Number)]
    .map(v => v.toString(16).padStart(2, "0")).join("");
}

export function designSkeleton(name: string, themes: { scheme: string; facts: string }[], files: Map<string, Buffer>, api: number, fullscreen: boolean) {
  const review: { scheme: string; node: number; id?: string; reason: string }[] = [];
  const builders: string[] = [];
  const backgrounds: Record<string, string> = {};
  let usesTracking = false, adaptiveHeight = 0;
  const usesInsets = fullscreen;
  function fontWeight(css: string, span = false) {
    const weight = Math.max(100, Math.min(900, Math.round(Number(css))));
    if (weight % 100 && api >= (span ? 24 : 12)) return `.fontWeight(${weight}, { enableVariableFontWeight: true })`;
    return `.fontWeight(${Math.round(weight / 100) * 100})`;
  }
  for (const { scheme, facts } of themes) {
    const measured: Facts = JSON.parse(files.get(facts)!.toString());
    const { width, height } = measured.viewport;
    const status = measured.systemUi.find(b => b.kind === "status");
    let emittedAdaptation = false;
    const scrollers = new Map(measured.scrollers.map(item => [item.index, item]));
    if (measured.nativeScroll) {
      scrollers.set(measured.nativeScroll.index, measured.nativeScroll);
      adaptiveHeight = height;
    }
    const children = new Map<number, MeasuredElement[]>();
    for (const node of measured.nodes) {
      if (node.parent == null || node.style.display === "none" || measured.systemUi.some(b => b.index === node.index)) continue;
      const list = children.get(node.parent) ?? [];
      list.push(node);
      children.set(node.parent, list);
    }
    const mark = (el: ElementFact, reason: string) => review.push({ scheme, node: el.sourceIndex ?? el.index, id: el.id, reason });
    if (status && !fullscreen) mark(measured.nodes[status.index]!, "The host owns the status-bar background in a non-fullscreen window");
    function emit(el: ElementFact, depth: number, placement = ""): string {
      const { style: s, rect: r } = el;
      let kids: ElementFact[] = children.get(el.index) ?? [];
      if (s.display !== "contents" && (!r.width || !r.height)) {
        if (kids.some(k => k.rect.width && k.rect.height) || el.textRuns?.some(run => run.rect.width && run.rect.height))
          mark(el, "visible descendants of zero-size box");
        return "";
      }
      // Flex and block layout can place bare text alongside element children as its own box.
      if (el.textRuns?.length) {
        const inherited = Object.fromEntries(Object.entries(s).filter(([key]) =>
          key.startsWith("font-") || ["color", "text-align", "line-height", "letter-spacing", "word-spacing", "direction"].includes(key)));
        const ordered: ElementFact[] = [];
        let child = 0;
        for (const run of el.textRuns) {
          // Browser indices follow DOM order, including siblings omitted from the native layout.
          while (child < kids.length && (run.before === undefined || kids[child]!.index < run.before)) ordered.push(kids[child++]!);
          ordered.push({ ...el, ...run, index: -1, sourceIndex: el.index,
            tag: "#text", id: undefined, textRuns: undefined, inlineText: undefined, wrappedLines: undefined, visibleText: run.text, before: undefined, after: undefined,
            image: undefined, attributes: {}, style: { ...inherited, display: "inline", visibility: "visible", "border-radius": "0px" } });
        }
        kids = ordered.concat(kids.slice(child));
      }
      if (s.display === "contents") {
        mark(el, "display:contents grouping");
        return kids.map(k => emit(k, depth)).join("\n");
      }
      const pad = "  ".repeat(depth);
      const reviewFeatures = ["background-image", "box-shadow", "transform", "mask-image", "clip-path", "filter"]
        .filter(key => s[key] && s[key] !== "none");
      if (reviewFeatures.length) mark(el, reviewFeatures.join(", "));
      if (el.before || el.after) mark(el, "generated pseudo-element content");
      if (["input", "select", "textarea", "button", "progress", "a"].includes(el.tag) || (el.attributes.role && el.attributes.role !== "img")) mark(el, "native control or interaction");
      const padding = sides.map(side => px(s["padding-" + side]));
      const borders = sides.map(side => s["border-" + side]?.match(/^([\d.]+)px (\w+) (.+)$/));
      const borderWidth = borders.map(b => Number(b?.[1] ?? 0));
      const adapt = measured.nativeScroll?.index === el.index;
      if (el.clipped_x) mark(el, "Horizontally clipped content: " + el.clipped_x + " CSS px.");
      if (el.clipped_y) mark(el, (adapt ? "Native vertical Scroll requested. Original reference remains clipped by " :
        "Vertically clipped content. Review before opting into source.scroll. Hidden distance ") + el.clipped_y.delta + " CSS px.");
      const reserve = round(Math.max(0, height - r.height));
      const offset = !status ? "0" : fullscreen ? `Math.min(${round(status.height)}, this.safeTop)` : round(status.height);
      const blockHeight = adapt ? `Math.max(1, Math.min(${round(r.height)}, this.contentHeight - ${reserve} + ${offset}))` : round(r.height);
      const mods = [`.width(${round(r.width)}).height(${blockHeight})`];
      if (el.id) mods.push(".id(" + quote(el.id) + ")");
      const label = el.attributes["aria-label"] || el.attributes.alt;
      if (label) mods.push(".accessibilityText(" + quote(label) + ")");
      const bg = color(s["background-color"]);
      if (bg && bg !== "#00000000") mods.push(".backgroundColor(" + quote(bg) + ")");
      if (!bg && s["background-color"]) mark(el, "CSS background color space");
      if (s.visibility !== "visible") mods.push(".visibility(Visibility.Hidden)");
      if (Number(s.opacity) < 1) mods.push(`.opacity(${Number(s.opacity)})`);
      if (borderWidth.some(Boolean)) {
        mods.push(".borderWidth(" + edgeValues(borderWidth) + ")");
        mods.push(".borderColor(" + edgeValues(borders.map(b => quote(color(b?.[3]) ?? "#00000000"))) + ")");
        if (borders.some(b => b && Number(b[1]) && (b[2] !== "solid" || !color(b[3])))) mark(el, "border paint");
      }
      const radius = s["border-radius"];
      if (radius && /^[\d.]+px$/.test(radius)) {
        if (px(radius)) mods.push(`.borderRadius(${px(radius)})`);
      } else if (radius?.endsWith("%") && /^[\d.]+%$/.test(radius) && r.width === r.height) {
        mods.push(`.borderRadius(${round(Math.min(50, parseFloat(radius)) * r.width / 100)})`);
      } else mark(el, "non-uniform or relative corner radius");
      if (["hidden", "clip", "auto", "scroll"].includes(s["overflow-y"]!) || ["hidden", "clip"].includes(s["overflow-x"]!)) mods.push(".clip(true)");
      const applyPadding = padding.some(Boolean) ? ".padding(" + edgeValues(padding) + ")" : "";
      const finish = (expr: string) => pad + expr + mods.join("") + placement;
      const attrs = el.attributes;
      const checked = attrs["aria-checked"] === "true" || (attrs["aria-checked"] == null && attrs.checked != null);
      if ((el.tag === "input" && attrs.type === "range") || attrs.role === "slider") {
        const min = Number(attrs["aria-valuemin"] ?? attrs.min ?? 0), max = Number(attrs["aria-valuemax"] ?? attrs.max ?? 100);
        const value = Number(attrs["aria-valuenow"] ?? attrs.value ?? (min + max) / 2), step = Number(attrs.step ?? 1);
        if ([min, max, value, step].every(Number.isFinite) && max > min && step > 0 && step <= max - min && value >= min && value <= max &&
          attrs["aria-orientation"] !== "vertical" && r.width > r.height) {
          mark(el, "Slider initial range only. Bind onChange to application state.");
          return finish(`Slider({ min: ${min}, max: ${max}, value: ${value}, step: ${step} })`);
        }
        mark(el, "Unsupported range or orientation. Review before adding slider behavior.");
      }
      if (el.tag === "div" && r.width > r.height * 3 && kids.some(k => k.rect.width >= r.width * 0.8 && k.rect.height <= r.height / 3)
        && kids.some(k => k.rect.width >= 6 && Math.abs(k.rect.width - k.rect.height) < 1 && k.rect.width <= r.height * 2))
        mark(el, "Possible drawn slider. Static shapes have no range or interaction. Supply input type=range or role=slider with ARIA values.");
      if (r.y <= 1 && r.width >= width * 0.9 && r.height <= 60 && kids.some(k => /^\d{1,2}:\d{2}$/.test(k.text.trim())))
        mark(el, "Possible status bar. Identify a dedicated non-interactive band in system_bars before excluding it.");
      if (attrs.role === "switch" || (el.tag === "input" && attrs.type === "checkbox")) {
        const type = attrs.role === "switch" ? "Switch" : "Checkbox";
        let toggle = `Toggle({ type: ToggleType.${type}, isOn: ${checked} })`;
        if (checked && bg && bg !== "#00000000") toggle += ".selectedColor(" + quote(bg) + ")";
        const point = kids.length === 1 ? color(kids[0]!.style["background-color"]) : undefined;
        if (point && type === "Switch") toggle += ".switchPointColor(" + quote(point) + ")";
        return finish(toggle);
      }
      if (el.tag === "textarea" || (el.tag === "input" && ["text", "search", "email", "tel", "url"].includes(attrs.type || "text"))) {
        const control = el.tag === "textarea" ? "TextArea" : "TextInput";
        return finish(control + "({ text: " + quote(attrs.value ?? el.text) + ", placeholder: " + quote(attrs.placeholder ?? "") + " })" + applyPadding);
      }
      if (el.image && /^asset_[a-f0-9]{20}\.(png|svg)$/.test(el.image)) {
        const fit = ({ contain: "Contain", cover: "Cover", fill: "Fill", "scale-down": "ScaleDown", none: "None" } as Record<string, string>)[s["object-fit"]!];
        return finish("Image($r('app.media." + el.image.replace(/\.(png|svg)$/, "") + "')).objectFit(ImageFit." + (fit ?? "Contain") + ")" + applyPadding);
      }
      if (el.image) mark(el, "unmapped image resource");
      const allInline = kids.every(c => c.style.display === "inline");
      if (el.inlineText || (el.text.trim() && allInline && !el.textRuns)) {
        if (!el.inlineText && kids.length) mark(el, "mixed inline typography");
        if (!el.wrappedLines && el.lines.some(line => line.y !== el.lines[0]!.y) && !el.inlineText?.some(run => run.text === "\n"))
          mark(el, "multiline wrapping needs review");
        const value = el.visibleText ?? el.inlineText?.map(run => run.text).join("") ?? el.text, size = px(s["font-size"]), weight = Number(s["font-weight"]);
        const ink = color(s.color);
        if (!ink) mark(el, "CSS text color space");
        let text = "Text(" + quote(value) + ")";
        const innerWidth = r.width - padding[1]! - padding[3]! - borderWidth[1]! - borderWidth[3]!;
        if (el.inlineText || el.wrappedLines) {
          const renderSpan = (run: { node: number; text: string; width?: number }) => {
            const owner = measured.nodes[run.node]!, span = owner.style;
            let code = "Span(" + quote(run.text) + ")";
            if (span["font-size"] !== s["font-size"]) code += `.fontSize(${px(span["font-size"])})`;
            if (span["font-weight"] !== s["font-weight"]) code += fontWeight(span["font-weight"]!, true);
            if (span["font-style"] !== s["font-style"]) code += ".fontStyle(FontStyle." + (span["font-style"] === "italic" ? "Italic" : "Normal") + ")";
            if (span.color !== s.color) {
              const runColor = color(span.color);
              if (runColor) code += ".fontColor(" + quote(runColor) + ")";
              else mark(owner, "CSS text color space");
            }
            if (run.width !== undefined && run.text.trim()) {
              usesTracking = true;
              code += `.letterSpacing(this.tracking(${quote(run.text)}, ${px(span["font-size"])}, ${Number(span["font-weight"])}, ${round(run.width)}, ${round(innerWidth)}, ${[...run.text].length}, ${px(span["letter-spacing"])}${span["font-style"] === "italic" ? ", FontStyle.Italic" : ""}))`;
            } else if (span["letter-spacing"] !== s["letter-spacing"]) code += `.letterSpacing(${px(span["letter-spacing"])})`;
            return pad + "  " + code;
          };
          let spans: string[];
          if (el.wrappedLines) {
            spans = el.wrappedLines.flatMap((line, i) => {
              const pieces = line.fragments.map(renderSpan);
              if (i && line.separator) pieces.unshift(pad + "  Span(" + quote(line.separator) + ")");
              return pieces;
            });
            if (!label) mods.push(".accessibilityText(" + quote(value) + ")");
          } else spans = el.inlineText!.map(renderSpan);
          // Inline wrappers can carry paint or semantics even when only their descendants contain text.
          const inspect = (child: MeasuredElement) => {
            if (child.before || child.after || child.style["background-color"] !== "rgba(0, 0, 0, 0)" ||
                child.style["vertical-align"] !== "baseline" || child.style["text-decoration-line"] !== "none" ||
                Number(child.style.opacity) < 1 || child.style["background-image"] !== "none" ||
                sides.some(side => px(child.style["padding-" + side]) || px(child.style["margin-" + side]) || parseFloat(child.style["border-" + side]!)) ||
                child.style["font-family"] !== s["font-family"] || child.rendered_fonts?.some(font => font.isCustomFont))
              mark(child, "inline styling needs review");
            for (const nested of children.get(child.index) ?? []) inspect(nested);
          };
          for (const child of kids) inspect(child);
          text = "Text() {\n" + spans.join("\n") + "\n" + pad + "}";
        }
        text += `.fontSize(${size})` + fontWeight(s["font-weight"]!);
        if (ink) text += ".fontColor(" + quote(ink) + ")";
        if (s["font-style"] === "italic") text += ".fontStyle(FontStyle.Italic)";
        const align = s["text-align"];
        if (align === "center" || align === "right" || align === "end") text += ".textAlign(TextAlign." + (align === "center" ? "Center" : "End") + ")";
        let lineHeight = px(s["line-height"]);
        if (!lineHeight && el.wrappedLines) {
          const [first, second] = el.wrappedLines;
          const stride = second!.y - first!.y;
          if (stride > 0 && el.wrappedLines.every((line, i) => Math.abs(line.y - first!.y - i * stride) < 0.5)) lineHeight = round(stride);
        }
        if (lineHeight) text += `.lineHeight(${lineHeight}).halfLeading(true)`;
        const spacing = px(s["letter-spacing"]);
        if (!el.wrappedLines && !kids.length && el.lines.length === 1 && value.length > 1 && /^[\p{Script=Latin}\p{Script=Han}\p{N}\p{P}\p{Zs}]+$/u.test(value) && s.direction === "ltr") {
          const advance = el.lines[0]!.width;
          if (advance <= innerWidth && innerWidth - advance < size) {
            // Range and native Text may shape different advances. Keep CSS tracking in a tight box.
            if (spacing) text += `.letterSpacing(${spacing})`;
            text += `.minFontSize(${round(size * 0.9)}).maxFontSize(${size}).heightAdaptivePolicy(TextHeightAdaptivePolicy.MIN_FONT_SIZE_FIRST)`;
          } else {
            usesTracking = true;
            text += `.letterSpacing(this.tracking(${quote(value)}, ${size}, ${weight}, ${round(advance)}, ${round(innerWidth)}, ${[...value].length}, ${spacing}${s["font-style"] === "italic" ? ", FontStyle.Italic" : ""}))`;
          }
          text += ".maxLines(1).wordBreak(WordBreak.BREAK_ALL)";
        } else if (spacing) text += `.letterSpacing(${spacing})`;
        if (s.direction !== "ltr" || (s["word-spacing"] !== "0px" && s["word-spacing"] !== "normal")) mark(el, "text direction or word spacing");
        if (el.rendered_fonts?.some(font => font.isCustomFont)) mark(el, "custom typeface");
        return finish(text + applyPadding);
      }
      if (el.text.trim() && !el.textRuns) mark(el, "mixed block and text content");
      const scroller = scrollers.get(el.index);
      const kidsVisible = kids.filter(k => k.rect.width && k.rect.height || k.style.display === "contents");
      const row = s.display?.includes("flex") && s["flex-direction"] === "row";
      const x = r.x + padding[3]! + borderWidth[3]!, y = r.y + padding[0]! + borderWidth[0]!;
      const gap = px(s[row ? "column-gap" : "row-gap"] ?? s.gap);
      let end = row ? x : y;
      const stack = kidsVisible.some(k => {
        const start = row ? k.rect.x : k.rect.y, overlaps = start < end - 0.05;
        end = start + (row ? k.rect.width : k.rect.height);
        return overlaps || ["absolute", "fixed", "sticky"].includes(k.style.position!);
      }) || s.display?.includes("grid") || /reverse/.test(s["flex-direction"]!);
      if (stack) mark(el, "positioned layout at the captured viewport");
      const container = stack ? "Stack({ alignContent: Alignment.TopStart })" :
        (row ? "Row" : "Column") + (gap ? `({ space: ${gap} })` : "()");
      const align = stack ? "" : row ? ".alignItems(VerticalAlign.Top)" : ".alignItems(HorizontalAlign.Start)";
      const inset = scroller ? 1 : 0;
      end = row ? x : y;
      const lines = kidsVisible.map(k => {
        const dx = round(k.rect.x - (row && !stack ? end : x)), dy = round(k.rect.y - (!row && !stack ? end : y));
        end = (row ? k.rect.x + k.rect.width : k.rect.y + k.rect.height) + gap;
        const place = stack ? `.position({ x: ${round(k.rect.x-r.x)}, y: ${round(k.rect.y-r.y)} })` :
          dx || dy ? `.margin({ left: ${dx}, top: ${dy} })` : "";
        return emit(k, depth + 1 + inset, place);
      }).filter(Boolean);
      const containerEnd = pad + "  ".repeat(inset) + "}" + align;
      const content = container + " {\n" + lines.join("\n") + "\n" + containerEnd;
      if (scroller) {
        if (adapt) emittedAdaptation = true;
        const h = scroller.height + scroller.delta;
        return finish("Scroll() {\n" + pad + "  " + content + `.width('100%').height(${h})` + applyPadding +
          "\n" + pad + "}.scrollBar(BarState.Off).align(Alignment.TopStart)");
      }
      return finish(content + (stack ? "" : applyPadding));
    }
    const doc = measured.nodes[0]!, body = measured.nodes.find(node => node.tag === "body")!;
    // The CSS canvas also paints the body's background outside its border box.
    const canvasColor = color(doc.style["background-color"]), bodyColor = color(body.style["background-color"]);
    const background = canvasColor && canvasColor !== "#00000000" ? canvasColor :
      bodyColor && bodyColor !== "#00000000" ? bodyColor : "#ffffffff";
    backgrounds[scheme] = background;
    const docScroll = scrollers.get(doc.index);
    const scrollId = docScroll && doc.id ? ".id(" + quote(doc.id) + ")" : "";
    const position = `.position({ x: ${round(body.rect.x)}, y: ${round(body.rect.y)} })`;
    const content = emit(body, docScroll ? 4 : 3, position);
    invariant(!measured.nativeScroll || emittedAdaptation, "CAPABILITY_UNAVAILABLE", "Selected scroll box was not emitted");
    const frame = docScroll ? "    Scroll() {\n      Stack({ alignContent: Alignment.TopStart }) {\n" + content +
      "\n      }.width(" + width + ").height(" + (docScroll.height + docScroll.delta) + ")\n    }.scrollBar(BarState.Off)" + scrollId :
      "    Stack({ alignContent: Alignment.TopStart }) {\n" + content + "\n    }";
    // The browser canvas includes the declared system row. The native content starts inside the safe area.
    const origin = !status ? "" : fullscreen ? `.offset({ y: -Math.min(${round(status.height)}, this.safeTop) })` :
      `.offset({ y: -${round(status.height)} })`;
    builders.push(`  @Builder\n  ${scheme}Layout() {\n${frame}.width(${width}).height(${height})${origin}\n  }`);
  }
  const tracking = usesTracking ? `
  private tracking(value: string, size: number, weight: number, target: number, box: number, count: number, spacing: number, fontStyle: FontStyle = FontStyle.Normal): number {
    const ui = this.getUIContext();
    if (Math.abs(ui.fp2px(1) - ui.vp2px(1)) > 0.01) return spacing;
    const measure = ui.getMeasureUtils();
    const natural = ui.px2vp(measure.measureText({ textContent: value, fontSize: size, fontWeight: weight, fontStyle: fontStyle }));
    // The text box and its measured advance round to physical pixels independently.
    const limit = ui.px2vp(Math.max(0, Math.floor(ui.vp2px(box)) - 1));
    const fitted = Math.min(target, limit);
    const lower = spacing - size * 0.1;
    const tracking = Math.max(lower, Math.min(spacing + size * 0.1, (fitted - natural) / count));
    if (target + size < box) return tracking;
    const occupied = ui.px2vp(measure.measureText({ textContent: value, fontSize: size, fontWeight: weight, fontStyle: fontStyle, letterSpacing: tracking }));
    return Math.max(lower, tracking - Math.max(0, occupied - limit) / count);
  }
` : "";
  const insets = usesInsets ? `
  @Env(SystemProperties.WINDOW_AVOID_AREA) avoid: window.UIEnvWindowAvoidAreaInfoVP;
  @Computed get safeTop(): number { return Math.max(this.avoid.statusBar.topRect.height, this.avoid.cutout.topRect.height); }
` : "";
  const adjust = adaptiveHeight ? ".onAreaChange((_, area) => { this.contentHeight = Number(area.height); })" : "";
  const layout = "if (this.dark) { this.darkLayout() } else { this.lightLayout() }";
  const safeLayout = fullscreen ? `Stack({ alignContent: Alignment.TopStart }) {
        ${layout}
      }.width('100%').height('100%').clip(true)${adjust}` : layout;
  const edges = fullscreen ? `
      .padding({ top: this.safeTop, bottom: Math.max(this.avoid.navigationIndicator.bottomRect.height, this.avoid.cutout.bottomRect.height),
        left: Math.max(this.avoid.statusBar.leftRect.width, this.avoid.cutout.leftRect.width, this.avoid.navigationIndicator.leftRect.width),
        right: Math.max(this.avoid.statusBar.rightRect.width, this.avoid.cutout.rightRect.width, this.avoid.navigationIndicator.rightRect.width) })
      .ignoreLayoutSafeArea([LayoutSafeAreaType.SYSTEM], [LayoutSafeAreaEdge.ALL])` : "";
  const code = `import { common, ConfigurationConstant } from '@kit.AbilityKit';${usesInsets ? "\nimport { window } from '@kit.ArkUI';" : ""}

@Entry
@Component${api >= 23 ? "V2" : ""}
struct ${name} {
  @${api >= 23 ? "Local" : "State"} dark: boolean = false;${adaptiveHeight ? "\n  @" + (api >= 23 ? "Local" : "State") + " contentHeight: number = " + adaptiveHeight + ";" : ""}
  private listener: number = -1;
${insets}

  aboutToAppear(): void {
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext | undefined;
    if (!context) return;
    this.dark = context.config?.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
    this.listener = context.getApplicationContext().on('environment', {
      onConfigurationUpdated: config => {
        if (config.colorMode !== undefined) this.dark = config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
      },
      onMemoryLevel: () => {}
    });
  }

  aboutToDisappear(): void {
    if (this.listener < 0) return;
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext | undefined;
    context?.getApplicationContext().off('environment', this.listener);
    this.listener = -1;
  }
${tracking}
${builders.join("\n\n")}

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      ${safeLayout}
    }.width('100%').height('100%')
      .backgroundColor(this.dark ? ${quote(backgrounds.dark!)} : ${quote(backgrounds.light!)})${fullscreen ? "" : adjust}${edges}
  }
}
`;
  return { code, review };
}
