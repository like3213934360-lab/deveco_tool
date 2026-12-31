import { z } from "zod";
import { maxLayoutIssues, supportsLiveLayoutDetails } from "../core/action-fields.js";
import { errorResult, invariant, ToolError } from "../core/errors.js";
import { FRAME_WAIT_MS } from "../core/limits.js";
import { baselineName } from "../domains/quality.js";
import { batchAdvice, breakPath, repeatHint } from "../domains/repeat.js";
import { flowId, selectorSchema, type Selector } from "../domains/selectors.js";
import type { UiNode } from "../domains/ui.js";
import { assertSchema, batchStepSchema, scrollBudget, SYNC_HOLD_MS, SYNC_SCROLL_MS, uiActionJob, uiOpSchema } from "../domains/ui-input.js";
import { fields, SYNC_WAIT_MS, tool } from "../registry.js";
import { startAndWait } from "./jobs.js";

async function presentFrames(frames: { artifact_id?: string }[] | undefined, signal: AbortSignal, live: boolean) {
  const ids = frames?.flatMap(f => f.artifact_id ? [f.artifact_id] : []);
  if (!ids?.length) return {};
  try {
    const { presentImages } = await import("../domains/gallery.js");
    const { _image, ...gallery } = await presentImages(ids, ids.length === 1 ? "originals" : "overview", signal);
    // A smart act can also return a live frame, either now or after a frame job.
    return live ? { ...gallery, _checkpointImages: _image } : { ...gallery, _image };
  } catch (error) {
    signal.throwIfAborted();
    return { passed: false, presentation_error: errorResult(error), hint: "Images could not be returned. Check executed steps before continuing." };
  }
}

const smartFields = {
  smart: z.enum(["auto", "frame"]).optional().describe("auto: controls first. frame: live image. Primary display only. Omit window/display, format/width, diff/verify_change."),
  session_id: z.uuid().optional(),
  grant: z.strictObject({ source: z.literal("user"), bundle: z.string().regex(/^[\w.]+$/),
    permission: z.string().regex(/^ohos\.permission\.[A-Z_]+$/), scope: z.enum(["once", "while_using", "always"]),
    expires_at: z.int().positive() }).optional().describe("Explicit user permission. Epoch ms, max 10 min."),
};

const testFields = {
  test_id: z.string().min(1).optional().describe("test_step/review: stored session target; conflicting target rejected; test_finish/test_log/test_export need no device"),
  checklist_item: z.number().int().min(1).max(50).optional().describe("1-based, required for multi-item plans"),
};
const testGuidance = "test_start(plan,bundle); add test_id+checklist_item to act smart=auto steps+assert or replay. Reuse test_frames[].test_step as layout/review step. test_finish preview=true for gaps.";

function layoutSelectorError(input: Record<string, unknown>, selector: Selector) {
  if (!supportsLiveLayoutDetails(input) || input.bar_checks)
    return "Layout selector requires one live tree. Omit bar_checks, source_lines, project, forms and linked tests.";
  if (!Object.keys(selector).length || selector.index !== undefined || selector.state === "present" || selector.state === "covered")
    return "Supply a selector for one visible layout root. Omit index and hidden or covered states.";
  if (input.bundle !== undefined && selector.bundle !== undefined && selector.bundle !== input.bundle)
    return "The layout and selector bundles must match.";
}

export const uiTool = tool({
  name: "ui",
  focused: "One act smart=auto steps+assert (visible|hidden) unique to destination. Entry may remain. act: bundle in selectors only, never top-level. act limit: final_tree. Pure navigation: learn_flow. Verify keys via tree/code query include_code. .id=key. Labels=text. Steps auto-wait. op=wait only: selector or idle_ms. Top-level act wait/request_key: standalone timed long press or extended scroll. >30s hold/>38s scroll: non-smart. direction=up for later rows. scroll_offset only scroll_find. swipe uses speed. duration_ms for long_click only. progress/effect_verified. Consent: smart=auto stops. Legacy may accept. Icons: observe smart=frame (no manual_setup), act smart=frame session_id+frame_id one gesture, image px. tree: limit,offset,bundle. find: selectors. grep/max_chars only for test_log. tree/find/assert allow session_id. Stop session. Smart: omit width/format/diff/verify_change. windows: target,all only. " + testGuidance,
  title: "Device UI",
  description: [
    "Known path: one act smart=auto steps + assert unique to destination, exactly one of visible or hidden. Unknown icon: observe smart=frame (no manual_setup) then act smart=frame with current session_id and frame_id for one gesture in image pixels. session: status/show/pause/takeover/release/resume/stop. grant only explicit user permissions.",
    "Batch act steps=[...]: waits for each element, stops at first failure. Put bundle inside selectors only. Omit top-level bundle, wait and request_key for steps. Check progress, stopped_at, effect_verified. after=changes to app's on-screen elements, no extra observe. limit adds final_tree from this snapshot.",
    "For checks during clicks use action=act with zero-based checkpoints, screenshots=all for overview or issues for findings. ArkUI .id() → selector.key. Use assert + selectors, not screenshots alone. Only op=wait accepts idle_ms.",
    "layout: current screen. inspector/layout source_lines: debugLine. tree/find: controls. tree/find/assert accept session_id for a primary display read without smart, window, display, all_windows or refs. observe adds screenshot. refs=true: one-use act ref. windows/displays. diagnose: bundle.",
    'selector/visible/hidden: objects, e.g. {"text":"Hi"}. swipe/drag to=end; scroll_find to=selector. Reuse via ui_flow list/show. Repeated pure navigation: learn_flow. Explicit save from launch: steps+assert+save_flow.',
    "Legacy auto consent (agreements_accepted) and setup preserving defaults (onboarding_completed) by window text/control state, never app names/fixed IDs. If still blocked, observe; never blindly repeat.",
    "visual: PNGs/baseline. perf: scroll smoothness/jank. For device compare_perf, pass bundle + unique visible start selector on both runs, with identical steps and repeat. wait/request_key: layout forms and form, smart observe, standalone timed long press or extended scroll jobs only. record_start/record_stop/record_status: MP4. record_receipts/record_archive/record_restore.",
    testGuidance,
    "Single check: test_step(test_id, op/selector or visible/hidden). review(test_id+requirement) captures an image; inspect it before review(test_id+review_id+outcome+reason) -> test_finish -> test_log/test_export. Omit outcome/review_id on capture.",
  ].join(" "),
  schema: z.object({
    ...smartFields,
    session_op: z.enum(["status", "show", "pause", "takeover", "release", "resume", "stop"]).optional().describe("session_id required except status by exact target"),
    frame_id: z.uuid().optional().describe("One gesture in the returned image's pixel space"),
    frame_mode: z.literal("latest").optional().describe("observe smart=frame only. Motion, read-only, no refs or frame_id."),
    action: z.enum(["session", "observe", "screenshot", "tree", "inspector", "find", "act", "assert", "windows", "displays", "diagnose", "perf", "visual", "layout", "record_start", "record_stop", "record_status", "record_receipts", "record_archive", "record_restore",
      "test_start", "test_step", "review", "test_finish", "test_log", "test_export", "form"]),
    form_action: z.enum(["inventory", "platform", "catalog", "exercise", "matrix"]).optional().describe("exercise: owned instance; matrix: form_cases"),
    form_index: z.number().int().min(0).max(99).optional(),
    max_pages: z.number().int().min(1).max(30).optional(),
    form_cases: z.array(z.object({ target: z.string().min(1).optional(),
      emulator: z.object({ device_type: z.string().min(1), os_version: z.string().min(1) }).strict().optional(),
      form_index: z.number().int().min(0).max(99),
    }).strict().refine((v) => !!v.target !== !!v.emulator, "Each case requires exactly one target or emulator")).min(1).max(20).optional(),
    target: fields.target,
    product: fields.product,
    window: z.number().int().optional().describe("Window ID; touch/text or evidence"),
    all_windows: z.boolean().optional().describe("All displays; excludes window"),
    node: z.string().optional().describe("Tree subtree id/key or inspector exact component id"),
    refs: z.boolean().optional().describe("tree/observe on default screen: compact refs expire after one act, a change, or 60s"),
    ref: z.string().regex(/^@[\w-]{8}\.(0|[1-9]\d{0,4})$/).optional().describe("Single act click/double_click/long_click/input/clear_text only. No automatic actions or flow capture."),
    display: z.number().int().optional().describe("UI display ID"),
    save_path: z.string().optional().describe("screenshot/record_stop: absolute copy; expires after 24h if unchanged"),
    depth: z.number().int().min(0).max(100).optional().describe("0 all, 1 root"),
    all: z.boolean().optional().describe("windows(target,all?): include system. displays: id,Hz,VPR,rotation"),
    discard: z.boolean().optional().describe("record_stop: skip download"),
    external: z.boolean().optional().describe("record_stop: foreign recording"),
    receipt_id: z.string().optional(),
    ...testFields,
    preview: z.literal(true).optional().describe("test_finish only. List missing checks and pending reviews without closing."),
    screenshots: z.enum(["final_and_issues", "issues", "all"]).optional(),
    checkpoints: z.array(z.int().nonnegative()).min(1).max(12).optional().describe("Layout after steps (0-based), screenshots=all"),
    capture: z.literal(true).optional().describe("test_step: retain this frame"),
    step: z.int().nonnegative().optional().describe("layout/review: saved test_step from test_frames, no device"),
    plan: z.string().max(20000).optional().describe("test_start: steps + expected results"),
    project: z.string().optional(),
    module: z.string().min(1).optional(),
    fresh_start: z.boolean().optional().describe("test_start: restart app; requires project"),
    description: z.string().max(500).optional(),
    requirement: z.string().max(2000).optional(),
    outcome: z.enum(["passed", "failed", "insufficient"]).optional().describe("review: judge only after seeing the image; omit on capture"),
    reason: z.string().max(2000).optional(),
    review_id: z.number().int().optional().describe("returned image id; never invent"),
    directory: z.string().optional().describe("test_export: absolute path for standalone report.html, Markdown, JSON and screenshots"),
    max_chars: z.number().int().min(-1).optional().describe("test_log only. -1 unlimited, default 5000. For tree use limit and offset."),
    grep: z.string().optional().describe("test_log only. For controls use find with selector.regex.text."),
    offset: z.number().int().min(0).optional(),
    selector: batchStepSchema.shape.selector,
    selectors: z.array(selectorSchema).min(1).max(128).optional().describe("find or act steps: ordered results from one final snapshot, default limit 1 each"),
    to: batchStepSchema.shape.to,
    touch: batchStepSchema.shape.touch,
    scroll_offset: batchStepSchema.shape.scroll_offset,
    duration_ms: z.number().int().min(500).max(60000).optional().describe("long_click only. For swipe use speed."),
    op: uiOpSchema.optional(),
    keys: batchStepSchema.shape.keys.describe("Chord or mouse modifiers"),
    button: batchStepSchema.shape.button,
    ticks: batchStepSchema.shape.ticks,
    verify_change: z.boolean().optional().describe("Legacy single act only. For smart use steps + assert."),
    diff: z.boolean().optional(),
    manual_setup: z.boolean().optional().describe("act only: disable auto setup, excludes grant. Omit on all reads."),
    cpu_session: z.string().min(1).optional().describe("act steps: code.debug foreground main thread sampling"),
    steps: z.array(batchStepSchema).min(1).max(30).optional().describe("act: replaces op, auto-waits. Extra conditions: op=wait + selector; perf: swipe/fling/drag/scroll only"),
    assert: assertSchema.optional().describe("act steps or smart op: one final visible/hidden check. session resume: reconcile. test_step uses top-level visible/hidden, never assert"),
    learn_flow: z.strictObject({ project: fields.project, module: z.string().min(1).optional(), id: z.string().regex(flowId),
      navigation_only: z.literal(true), task_id: z.uuid().optional(), candidate_id: z.uuid().optional() }).optional()
      .describe("smart=auto. Verify each page's key in source/tree before clicks/waits + assert.visible. Same task, second natural visit only: add both learned_flow IDs to save. No personal data, side effects or retries."),
    save_flow: z.object({ project: fields.project, module: z.string().min(1).optional(), id: z.string().regex(flowId), name: z.string().optional() }).optional()
      .describe("act steps + assert from launch only. Writes to project."),
    x: batchStepSchema.shape.x, y: batchStepSchema.shape.y, x2: batchStepSchema.shape.x2, y2: batchStepSchema.shape.y2,
    direction: batchStepSchema.shape.direction,
    text: batchStepSchema.shape.text,
    uri: z.string().min(1).max(4096).optional().describe("test_step: registered custom URI"),
    append: batchStepSchema.shape.append.describe("Input: keep existing text"),
    key: batchStepSchema.shape.key.describe("Key name/code"),
    speed: batchStepSchema.shape.speed,
    visible: selectorSchema.optional(),
    hidden: selectorSchema.optional(),
    timeout_ms: z.number().int().min(1).max(3600000).optional(),
    interactive: z.boolean().optional().describe("Default: labelled/interactive"),
    bundle: z.string().optional().describe("tree/find/observe filter. perf: bundle + start selector. act: step + assert selectors. Omit for windows."),
    format: z.enum(["jpeg", "png"]).optional(),
    width: z.number().int().min(240).max(2560).optional(),
    limit: z.number().int().min(1).max(2000).optional(),
    repeat: z.number().int().min(1).max(20).optional().describe("Perf: repeat supplied steps (default 1) or built-in swipe pairs (default 3)"),
    name: z.string().optional().describe("Baseline or recording"),
    reference_image: z.string().min(1).optional(),
    candidate_image: z.string().min(1).optional(),
    score_layout: z.string().min(1).optional().describe("HTML first-frame layout JSON with measured system bands for the pinned scorer"),
    score_script: z.string().min(1).optional().describe("Offline color/structure score: pinned ui_score.py, Python + Pillow"),
    update: z.boolean().optional().describe("Replace baseline"),
    context: z.string().max(256).optional().describe("Scene/theme/locale"),
    require_baseline: z.boolean().optional(),
    min_target_vp: z.number().min(1).max(100).optional(),
    source_lines: z.literal(true).optional().describe("layout via ArkUI inspector: include available debug lines"),
    strict_targets: z.boolean().optional().describe("Fail tiny targets"),
    threshold: z.number().int().min(1).max(64).optional(),
    bar_checks: z.boolean().optional().describe("Check control centers against measured system bars"),
    text_checks: z.boolean().optional().describe("Flag literal NaN, undefined and unresolved values"),
    state_checks: z.array(z.strictObject({ form: z.string().min(1).optional(), state: z.string().min(1).optional(),
      visible: selectorSchema.optional(), hidden: selectorSchema.optional() }).refine(rule => !!rule.visible !== !!rule.hidden,
      "Supply visible or hidden")).min(1).max(32).optional().describe("Matrix assertions filtered by form or fold state"),
    forms: z.array(z.enum(["phone", "tablet", "foldable", "widefold", "triplefold"])).min(1).max(5)
      .refine(a => new Set(a).size === a.length, "Duplicate forms").optional(),
    then_flow: z.string().optional().describe("Flow without required variables; form needs attach"),
    keep_running: z.boolean().optional().describe("Keep form emulators"),
    request_key: fields.requestKey,
    wait: fields.wait.describe("Job wait in ms. Omit on smart act and steps. For act only a standalone timed long press or container scroll job can wait."),
  }).superRefine((input, ctx) => {
    if (input.action === "test_start" && input.fresh_start && (!input.project || input.window !== undefined || input.display !== undefined))
      ctx.addIssue({ code: "custom", path: ["fresh_start"], message: "fresh_start requires project and chooses its own window and display" });
    if (input.visible && input.hidden) ctx.addIssue({ code: "custom", message: "Pass exactly one visible or hidden selector" });
    if (input.scroll_offset !== undefined && input.op !== "scroll_find" ||
        input.steps?.some(s => s.scroll_offset !== undefined && s.op !== "scroll_find"))
      ctx.addIssue({ code: "custom", message: "Only scroll_find uses scroll_offset. For later rows use scroll with the container selector and direction=up." });
    if (input.frame_mode && (input.smart !== "frame" || input.refs))
      ctx.addIssue({ code: "custom", message: "frame_mode=latest requires observe smart=frame without refs. Never use this image for input." });
    if (input.action === "act" && (input.wait !== undefined || input.request_key !== undefined) &&
        (input.smart || !uiActionJob(input)))
      ctx.addIssue({ code: "custom", message: "Omit wait and request_key on synchronous act. Use a selector wait step or assert.timeout_ms. Only standalone timed long presses and extended scroll jobs use wait." });
    if (input.action === "act" && (input.smart && uiActionJob(input) ||
        input.steps?.some(s => scrollBudget(s.op) !== undefined && (s.timeout_ms ?? 0) > SYNC_SCROLL_MS)))
      ctx.addIssue({ code: "custom", message: "Long press over 30000 ms or container scroll timeout over 38000 ms needs one standalone op without smart. Keep manual_setup=true to prevent automatic consent." });
    if (input.action === "session") {
      const inspect = input.session_op === "status" && input.target;
      if (!input.session_id && !inspect || input.interactive !== undefined && input.session_op !== "show" || input.assert && input.session_op !== "resume")
        ctx.addIssue({ code: "custom", message: "session_id required except status by target. interactive only on show, assert only on resume" });
    } else if (input.session_id && ["tree", "find", "assert"].includes(input.action)) {
      if (input.action === "assert" && !input.visible && !input.hidden) ctx.addIssue({ code: "custom", message: "Pass visible or hidden selector" });
      if (input.smart || input.frame_id || input.grant || input.window !== undefined || input.display !== undefined || input.all_windows || input.refs)
        ctx.addIssue({ code: "custom", message: "Session queries read the primary display. Omit smart, frame_id, grant, window, display, all_windows and refs." });
      const bundles = [input.bundle, input.selector?.bundle, input.visible?.bundle, input.hidden?.bundle, ...(input.selectors ?? []).map(s => s.bundle)];
      if (bundles.some(b => b !== undefined && (!/^[\w][\w.]*$/.test(b) || input.bundle !== undefined && b !== input.bundle)))
        ctx.addIssue({ code: "custom", message: "Use valid bundle names consistent with the query bundle" });
    } else if (!input.smart && (input.frame_id || input.grant || input.session_id || input.action === "observe" && (input.request_key || input.wait !== undefined))) {
      ctx.addIssue({ code: "custom", message: input.frame_id ? "Use act smart=frame with session_id and frame_id. No input sent." : "Session, grant and video waits require smart mode" });
    }
    if (input.smart) {
      if (input.window !== undefined || input.display !== undefined || input.format || input.width !== undefined)
        ctx.addIssue({ code: "custom", message: "Smart mode uses the primary display. Omit window, display, format and width." });
      if (input.frame_id && (!input.session_id || input.ref))
        ctx.addIssue({ code: "custom", path: ["frame_id"], message: "Use the same session_id and latest frame_id for one gesture. Omit ref." });
      if (input.manual_setup && input.grant)
        ctx.addIssue({ code: "custom", path: ["manual_setup"], message: "manual_setup excludes grant." });
      if (input.action === "act" && (input.verify_change !== undefined || input.diff !== undefined))
        ctx.addIssue({ code: "custom", message: "Smart act observes the result. Omit verify_change and diff. To verify a goal use steps + assert.visible or assert.hidden." });
    }
    if (input.learn_flow && (input.action !== "act" || input.smart !== "auto" || !input.steps || !input.assert?.visible ||
        input.session_id || input.ref || input.grant || input.save_flow || input.cpu_session || input.frame_id || input.test_id || input.checklist_item ||
        !!input.learn_flow.task_id !== !!input.learn_flow.candidate_id))
      ctx.addIssue({ code: "custom", path: ["learn_flow"], message: "Use independent smart=auto steps + assert.visible. No session, grant, save_flow, checklist or profiling. Both IDs only on the second visit." });
    if (input.cpu_session && input.action === "act" && !input.steps) ctx.addIssue({ code: "custom", message: "cpu_session requires steps" });
    if (input.action === "act" && !input.steps && (!input.smart && input.assert || input.save_flow || input.selectors)) ctx.addIssue({ code: "custom", message: "assert/save_flow/selectors require steps; use a one-step array for one action plus assertion" });
    if (input.action !== "act" && input.timeout_ms !== undefined && (input.timeout_ms < 100 || input.timeout_ms > 120000))
      ctx.addIssue({ code: "custom", path: ["timeout_ms"], message: "UI selector timeout_ms must be in 100–120000" });
    if (input.action === "layout" && input.limit !== undefined && (!supportsLiveLayoutDetails(input) || input.limit > maxLayoutIssues))
      ctx.addIssue({ code: "custom", path: ["limit"], message: `Use 1–${maxLayoutIssues} for live device layout only. Omit limit with source_lines, project, forms or linked tests.` });
    if (input.action === "layout" && input.selector) {
      const message = layoutSelectorError(input, input.selector);
      if (message) ctx.addIssue({ code: "custom", path: ["selector"], message });
    }
  }),
  params: (() => {
    const act = ["target", "op", "selector", "to", "touch", "scroll_offset", "duration_ms", "window", "display", "keys", "button", "ticks", "verify_change", "x", "y", "x2", "y2", "direction", "text", "append", "key", "speed"];
    return {
      session: ["target", "session_id", "session_op", "interactive", "assert"],
      act: [...act, "limit", "smart", "session_id", "frame_id", "grant", "cpu_session", "manual_setup", "checkpoints", "screenshots", "ref", "diff", "steps", "selectors", "assert", "save_flow", "learn_flow", "timeout_ms", "wait", "request_key", "test_id", "checklist_item"],
      observe: ["target", "smart", "frame_mode", "session_id", "request_key", "wait", "refs", "window", "display", "depth", "interactive", "limit", "bundle", "format", "width"],
      form: ["target", "project", "product", "bundle", "form_action", "form_index", "max_pages", "form_cases", "then_flow", "wait", "request_key"],
      screenshot: ["target", "window", "display", "save_path", "format", "width"],
      inspector: ["target", "window", "display", "depth", "limit", "offset", "bundle", "node"],
      tree: ["target", "session_id", "refs", "window", "display", "all_windows", "node", "depth", "interactive", "limit", "offset", "bundle"],
      find: ["target", "session_id", "selector", "selectors", "limit", "offset", "timeout_ms", "window", "display", "bundle"],
      assert: ["target", "session_id", "visible", "hidden", "timeout_ms", "window", "display", "bundle"],
      windows: ["target", "all"],
      displays: ["target", "all"],
      diagnose: ["target", "bundle", "window", "display"],
      perf: ["target", "steps", "repeat", "bundle", "selector"],
      visual: ["target", "window", "display", "project", "name", "update", "threshold", "require_baseline", "context", "reference_image", "candidate_image", "score_script", "score_layout"],
      layout: ["source_lines", "target", "window", "display", "limit", "selector", "project", "product", "bundle", "forms", "module", "text_checks", "bar_checks", "state_checks", "then_flow", "keep_running", "min_target_vp", "strict_targets", "request_key", "wait", "test_id", "checklist_item", "step"],
      record_start: ["target"], record_status: ["target"], record_stop: ["target", "discard", "external", "save_path"],
      record_receipts: ["target"], record_archive: ["target", "name", "reason"], record_restore: ["receipt_id"],
      test_start: ["target", "screenshots", "limit", "window", "display", "plan", "project", "module", "bundle", "fresh_start"],
      test_step: [...act, "capture", "limit", "test_id", "checklist_item", "description", "uri", "visible", "hidden", "timeout_ms"],
      review: ["step", "target", "window", "display", "test_id", "checklist_item", "requirement", "outcome", "reason", "review_id"],
      test_finish: ["target", "test_id", "preview"], test_log: ["target", "test_id", "grep", "max_chars"], test_export: ["target", "test_id", "directory"],
    };
  })(),
  async handler(input, ctx) {
    if (input.action === "session") {
      if (input.assert) (await import("../domains/ui-query.js")).validateSelector((input.assert.visible ?? input.assert.hidden)!);
      return (await import("../domains/ui-session.js")).controlSession(input, ctx.signal);
    }
    // Validate queries before automatic UI interactions or any explicit action.
    invariant(input.checklist_item === undefined || input.test_id, "INVALID_INPUT", "checklist_item requires test_id");
    if (input.action === "act" && input.test_id) {
      invariant(input.smart === "auto" && input.steps && input.assert && !input.save_flow && !input.learn_flow && !input.cpu_session && !input.frame_id && !input.ref,
        "INVALID_INPUT", "For a linked test use act smart=auto steps + assert. Omit save_flow, learn_flow, cpu_session, ref and frame_id.");
    }
    if (input.action === "layout" && (input.test_id || input.step !== undefined)) {
      invariant(input.test_id && input.window === undefined && input.display === undefined && !input.source_lines && !input.project && !input.forms,
        "INVALID_INPUT", "Linked layout requires test_id on the original default display. Omit source_lines, project and forms.");
      if (input.step !== undefined) invariant(Object.entries(input).every(([key, value]) => value === undefined ||
        ["action", "test_id", "step", "checklist_item", "target", "bundle"].includes(key)), "INVALID_INPUT", "A saved layout uses its original checks. Omit live layout options.");
    }
    if (input.refs) invariant(["tree", "observe"].includes(input.action) && !input.all_windows && input.window === undefined && input.display === undefined,
      "INVALID_INPUT", "refs requires a tree or observe on the default screen. Use selectors for a named window or display.");
    if (input.ref !== undefined) {
      const allowed = new Set(["action", "op", "target", "ref", "limit", "manual_setup", "diff", "verify_change", ...(input.smart ? ["smart", "session_id", "assert"] : []), ...(input.op === "input" ? ["text", "append"] : [])]);
      invariant(input.action === "act" && ["click", "double_click", "long_click", "input", "clear_text"].includes(input.op ?? "")
        && Object.entries(input).every(([k, v]) => v === undefined || allowed.has(k)),
        "INVALID_INPUT", "Use ref alone for a single click, double_click, long_click, input or clear_text on the default screen.");
    }
    const { validateSelector, matchesBundle } = await import("../domains/ui-query.js");
    if (input.action === "layout" && input.selector) {
      const message = layoutSelectorError(input, input.selector);
      if (message) throw new ToolError("INVALID_INPUT", message);
    }
    if (input.action === "find") {
      invariant(!!input.selector !== !!input.selectors, "INVALID_INPUT", "Pass exactly one of selector or selectors");
      if (input.selectors) {
        invariant(input.timeout_ms === undefined, "INVALID_INPUT", "Use selector for polling or selectors for one fresh snapshot");
        invariant(input.selectors.length * (input.limit ?? 1) <= 2000, "INVALID_INPUT", "A batch can request up to 2000 returned nodes in total");
      }
    }
    for (const selector of [input.selector, ...(input.selectors ?? []), input.to, input.visible, input.hidden, input.assert?.visible, input.assert?.hidden, ...(input.steps?.flatMap((step) => [step.selector, step.to]) ?? [])])
      if (selector) validateSelector(selector);
    // Domain callers also use this handler without the MCP schema boundary.
    invariant(!(input.visible && input.hidden), "INVALID_INPUT", "Pass exactly one visible or hidden selector");
    invariant(input.duration_ms === undefined || input.op === "long_click", "INVALID_INPUT", "duration_ms is for long_click only. For swipe use speed (200-40000).");
    if (input.timeout_ms !== undefined && input.action === "act") invariant(!input.steps && ["scroll_start", "scroll_end", "scroll_find"].includes(input.op ?? ""),
      "INVALID_INPUT", "Use a top-level act timeout_ms with scroll_start, scroll_end or scroll_find");
    const ui = await import("../domains/ui.js");
    const validateActionScope = ({ window, display }: { window?: number; display?: number }) => {
      if (window !== undefined) {
        invariant(input.op && !input.steps && ui.windowActions.has(input.op), "INVALID_INPUT", "Pass one supported window-scoped touch or text operation");
        invariant(input.op !== "pinch" && input.op !== "rotate" || input.selector, "INVALID_INPUT", "Window-scoped pinch and rotate require a selector");
      }
      if (display !== undefined) invariant(window !== undefined, "INVALID_INPUT", "Input on a named display requires a window on that display");
    };
    if (input.action === "act") {
      validateActionScope(input);
      invariant(!input.limit || input.steps || input.smart || input.diff !== false || input.verify_change,
        "INVALID_INPUT", "A single act with limit needs a final observation. Omit diff=false.");
      if (input.screenshots || input.checkpoints) invariant(input.steps && input.checkpoints && input.checkpoints.length === new Set(input.checkpoints).size &&
        input.checkpoints.every(i => i < input.steps!.length), "INVALID_INPUT", "Specify distinct zero-based checkpoints within steps");
    }
    if (input.action === "test_step") {
      invariant(input.test_id, "INVALID_INPUT", "test_id is required");
      invariant(!input.uri || !input.op, "INVALID_INPUT", "Pass URI or op");
      invariant(!input.uri || input.window === undefined && input.display === undefined, "INVALID_INPUT", "Deep links choose their own window and display");
      if (input.op) {
        const { validateBatchSteps } = await import("../domains/uibatch.js");
        invariant(input.duration_ms === undefined || input.duration_ms <= SYNC_HOLD_MS, "INVALID_INPUT", "Use a single ui act for a long press exceeding 30000 ms");
        validateBatchSteps([{ ...input, op: input.op }]);
      }
    }
    if (input.action === "act" && !input.steps) invariant((!!input.smart || !input.assert) && !input.save_flow && !input.selectors, "INVALID_INPUT", "assert/save_flow/selectors require steps; use a one-step array for one action plus assertion");
    if (input.action === "form") {
      invariant(input.form_action, "INVALID_INPUT", "form_action is required");
      if (input.form_action === "platform") invariant(input.max_pages === undefined, "INVALID_INPUT", "platform reads FormMgr without visiting desktop pages");
      if (input.form_action === "matrix") {
        invariant(input.form_cases && !input.target && input.form_index === undefined, "INVALID_INPUT", "matrix requires form_cases; place target/form_index inside each case");
        invariant(input.project || input.form_cases.every((c) => !c.emulator), "INVALID_INPUT", "Disposable emulator cases require a project to build and deploy");
      } else {
        invariant(!input.form_cases, "INVALID_INPUT", "form_cases is used only by matrix");
        invariant(input.form_action === "exercise" || input.form_index === undefined, "INVALID_INPUT", "form_index is used only by exercise");
      }
      if (input.form_action !== "inventory") (await import("../domains/forms.js")).formContext({ ...input, target: input.target ?? "" });
      if (input.then_flow) {
        invariant(input.project && ["exercise", "matrix"].includes(input.form_action), "INVALID_INPUT", "then_flow requires a project and exercise/matrix");
        const { readFlow, requireFlowVariables } = await import("../domains/flows.js");
        const flow = readFlow(input.project, input.then_flow);
        invariant(flow.start.mode === "attach", "INVALID_INPUT", "Card flows must attach to the current host");
        requireFlowVariables(flow);
        invariant(flow.assert?.visible || flow.assert?.hidden || flow.steps.some((step) => ["assertVisible", "assertHidden"].includes(step.action) && step.selector),
          "INVALID_INPUT", "Card flows require an explicit visible/hidden assertion; actions alone cannot verify content");
      }
      const kind = input.form_action === "exercise" ? "form_check" : input.form_action === "matrix" ? "form_matrix" : "form_inventory";
      const { wait, request_key, ...jobInput } = input;
      return startAndWait(kind, jobInput, request_key, wait ?? 1500, ctx.signal);
    }
    if (input.score_layout !== undefined) invariant(input.score_script, "INVALID_INPUT", "score_layout requires score_script");
    if (input.action === "visual") {
      if (input.score_script !== undefined) invariant(input.candidate_image && input.reference_image, "INVALID_INPUT", "score_script needs two local PNGs");
      if (input.reference_image) {
        invariant(input.name === undefined && input.update === undefined && input.require_baseline === undefined,
          "INVALID_INPUT", "reference_image cannot be combined with baseline fields");
        if (input.candidate_image !== undefined) {
          invariant(input.target === undefined && input.window === undefined && input.display === undefined,
            "INVALID_INPUT", "Offline visual comparison cannot include a device, window or display");
          return (await import("../domains/visual.js")).visualFiles(input.reference_image, input.candidate_image, input, ctx.signal);
        }
      } else {
        invariant(input.candidate_image === undefined && input.project && input.name && baselineName.test(input.name),
          "INVALID_INPUT", "Visual needs reference_image or project and valid baseline name (letters, digits, . _ -, max 80)");
      }
    }
    const { resolveTarget, deviceScreen, readDisplays } = await import("../domains/device.js");
    const uitest = () => import("../domains/uitest.js");
    const media = await import("../domains/ui-media.js");
    if (input.action === "review" && (input.step !== undefined || input.outcome !== undefined) || input.action === "layout" && input.step !== undefined) {
      invariant(input.test_id && input.window === undefined && input.display === undefined, "INVALID_INPUT", "Inspect saved evidence without window or display");
      const t = await uitest(), binding = await t.testBinding(input.test_id);
      invariant(!input.target || input.target === binding.target, "CONFLICT", "UI test belongs to another device");
      invariant(!input.bundle || input.bundle === binding.bundle, "CONFLICT", "UI test belongs to another app");
      if (input.action === "layout") return t.testLayout(binding, input, ctx.signal);
      return t.review(binding, input, ctx.signal);
    }
    if (input.action === "record_receipts") return media.recordingReceipts(input.target);
    if (input.action === "record_archive") {
      invariant(input.target && input.name, "INVALID_INPUT", "record_archive needs literal target and exact pending filename in name");
      return media.archiveRecording(input.target, input.name, input.reason);
    }
    if (input.action === "record_restore") {
      invariant(input.receipt_id, "INVALID_INPUT", "record_restore needs receipt_id");
      return media.restoreRecording(input.receipt_id);
    }
    // Test log/finish/export work from stored state and must not require a connected device.
    if (input.action === "test_log" || input.action === "test_finish" || input.action === "test_export") {
      invariant(input.test_id, "INVALID_INPUT", "test_id is required");
      const t = await uitest();
      if (input.action === "test_finish") return t.finishTest(input.test_id, input.preview, ctx.signal);
      if (input.action === "test_log") return t.testLog(input.test_id, { grep: input.grep, max_chars: input.max_chars }, ctx.signal);
      invariant(input.directory, "INVALID_INPUT", "directory is required");
      return t.exportTest(input.test_id, input.directory, ctx.signal);
    }
    if (input.action === "layout" && input.forms) {
      invariant(!input.source_lines, "INVALID_INPUT", "source_lines needs a single live inspector window");
      invariant(input.project, "INVALID_INPUT", "layout forms needs project");
      invariant(input.target === undefined && input.bundle === undefined && input.window === undefined && input.display === undefined, "INVALID_INPUT", "layout forms selects its own emulators and project bundle");
      return startAndWait("layout_check", { project: input.project, product: input.product, forms: input.forms, module: input.module, bar_checks: input.bar_checks, state_checks: input.state_checks, then_flow: input.then_flow, keep_running: input.keep_running, text_checks: input.text_checks, min_target_vp: input.min_target_vp, strict_targets: input.strict_targets }, input.request_key, input.wait ?? 3000, ctx.signal);
    }
    if (input.action === "layout") invariant(input.product === undefined && input.module === undefined && !input.state_checks && !input.then_flow && input.keep_running === undefined, "INVALID_INPUT", "product, module, state_checks, then_flow and keep_running require emulator forms");
    let projectTypes: string[] | undefined;
    if (input.action === "test_start" && input.project && !input.target) {
      const { inspectProject, runnableDeviceTypes } = await import("../domains/project.js");
      projectTypes = runnableDeviceTypes(inspectProject(input.project));
    }
    const binding = input.test_id && ["test_step", "review", "act", "layout"].includes(input.action)
      ? await (await uitest()).testBinding(input.test_id, ctx.signal) : undefined;
    invariant(!binding || !input.target || binding.target === input.target, "CONFLICT", "UI test belongs to another device");
    invariant(!binding || !input.bundle || binding.bundle === input.bundle, "CONFLICT", "UI test belongs to another app");
    if (binding && (input.action === "act" || input.action === "layout")) {
      const t = await uitest();
      const { bundle, checklist_item } = t.linkedApp(binding, input.checklist_item);
      input.checklist_item = checklist_item;
      invariant(!input.grant || input.grant.bundle === bundle, "CONFLICT", "Grant belongs to another test app");
      if (input.action === "act" && input.steps && input.assert) {
        input.steps = input.steps.map(step => ({ ...step, ...(step.selector && { selector: t.testSelector(step.selector, bundle) }),
          ...(step.to && { to: t.testSelector(step.to, bundle) }) }));
        input.assert = { ...input.assert, ...(input.assert.visible && { visible: t.testSelector(input.assert.visible, bundle) }),
          ...(input.assert.hidden && { hidden: t.testSelector(input.assert.hidden, bundle) }) };
      }
    }
    const target = await resolveTarget(binding?.target ?? input.target, ctx.signal, projectTypes);
    const selected = !input.uri && input.window === undefined && binding?.scope
      ? { window: binding.scope.window, display: input.display ?? binding.scope.display } : input;
    const scope = { window: selected.window, bundle: binding?.bundle ?? input.bundle, display: selected.display };
    const inputWindow = () => scope.window === undefined ? undefined : ui.visibleWindow(target, scope.window, scope.display, ctx.signal);
    const inputDisplay = async () => (await inputWindow())?.display ?? scope.display;
    const screenSize = async (display?: number) => {
      const { screen } = await deviceScreen(target, ctx.signal, display);
      return { w: screen.width, h: screen.height };
    };
    switch (input.action) {
      case "inspector": return (await import("../domains/ui-inspector.js")).inspectWindow(target, input, ctx.signal);
      case "windows": return { windows: await ui.listWindows(target, input.all, ctx.signal) };
      case "displays": {
        const displays = await readDisplays(target, ctx.signal);
        return { target, displays: input.all ? displays : displays.map(({ id, width, height }) => ({ id, width, height })) };
      }
      case "diagnose":
        invariant(input.bundle, "INVALID_INPUT", "diagnose requires bundle");
        return ui.diagnoseScreen(target, input.bundle, scope, ctx.signal);
      case "layout": {
        if (input.source_lines) return (await import("../domains/ui-inspector.js")).inspectLayout(target, input, ctx.signal);
        const { checkLayout, layoutViewport, readBars } = await import("../domains/layout.js");
        const checks = (nodes: UiNode[], size: Parameters<typeof checkLayout>[1], bundle?: string) => {
          const options = { bundle, limit: input.limit, text_checks: input.text_checks, min_target_vp: input.min_target_vp, strict_targets: input.strict_targets };
          const selector = input.selector;
          if (!selector) return options;
          invariant(!bundle || matchesBundle(selector, bundle), "CONFLICT", "The layout selector must target the app being checked");
          const { x = 0, y = 0, w, h } = size;
          const matches = ui.select(nodes, { ...selector, bundle: bundle ?? selector.bundle }).filter(({ rect }) =>
            rect && rect.x1 < x + w && rect.x2 > x && rect.y1 < y + h && rect.y2 > y);
          invariant(matches.length === 1, matches.length ? "UI_AMBIGUOUS" : "UI_NOT_FOUND",
            "Layout requires one visible root. Refine the selector.", { matches: matches.length });
          const root = matches[0]!;
          invariant(root.bundle && (bundle || !nodes.some(n => n.bundle && n.bundle !== root.bundle && n.visible !== false && n.rect)),
            "CONFLICT", "Select one layout bundle for subtree attribution");
          return { ...options, subtree: { root: root.i, nodes: new Set(ui.subtree(nodes, root.i).map(n => n.i)) } };
        };
        const details = (layout: ReturnType<typeof checkLayout>) => {
          if (!("more" in layout) || !layout.more || !supportsLiveLayoutDetails(input)) return layout;
          const hint = layout.issues.length === maxLayoutIssues
            ? `Issue details capped at ${maxLayoutIssues}. Counts include all issues.`
            : `For more details rerun ui layout with limit=${Math.min(maxLayoutIssues, layout.issues.length + layout.more)} on a stable screen. Each call captures a new tree. Keep thresholds unchanged.`;
          return { ...layout, hint: layout.hint ? `${layout.hint} ${hint}` : hint };
        };
        const selected = await inputWindow();
        const display = selected?.display ?? input.display;
        if (display !== undefined) {
          const [nodes, { screen, density }] = await Promise.all([ui.dumpTree(target, ctx.signal, { ...scope, display }), deviceScreen(target, ctx.signal, display)]);
          invariant(!selected || selected.bounds, "EVIDENCE_MISSING", "The window has no bounds");
          const [x, y, w, h] = selected?.bounds ?? [0, 0, screen.width, screen.height];
          const scopedNodes = x || y ? nodes.map(n => n.rect ? { ...n, rect: { x1: n.rect.x1 - x!, y1: n.rect.y1 - y!, x2: n.rect.x2 - x!, y2: n.rect.y2 - y! } } : n) : nodes;
          const bars = input.bar_checks ? await readBars(target, { ...scope, display }, screen, ctx.signal) : undefined;
          const size = { w: w!, h: h! };
          return { window: selected?.id, display, ...details(checkLayout(scopedNodes, size, { bars, density, ...checks(scopedNodes, size, input.bundle) })) };
        }
        const [nodes, { screen, density }, windows] = await Promise.all([ui.dumpTree(target, ctx.signal), deviceScreen(target, ctx.signal),
          ui.listWindows(target, !!input.bar_checks, ctx.signal)]);
        ctx.signal.throwIfAborted();
        const bundle = binding?.bundle ?? input.bundle ?? nodes.find((n) => n.bundle && !/systemui|sceneboard|launcher/.test(n.bundle) && n.text)?.bundle ?? undefined;
        const size = layoutViewport(nodes, bundle, windows, screen);
        const bars = input.bar_checks ? await readBars(target, { display: 0, bundle }, screen, ctx.signal, windows) : undefined;
        const layout = checkLayout(nodes, size, { bars, density, ...checks(nodes, size, bundle) });
        return { window: `${size.w}x${size.h}`, ...(bundle ? { bundle } : {}), ...(binding ? await (await uitest()).testLayout(binding, input, ctx.signal, { nodes, layout }) : details(layout)) };
      }
      case "visual": {
        const { visualCheck, visualReference } = await import("../domains/visual.js");
        const display = await inputDisplay();
        if (input.reference_image) return visualReference(target, input.reference_image, await screenSize(display), input, ctx.signal, display);
        const { deviceInfo } = await import("../domains/device.js");
        const info = await deviceInfo(target, ctx.signal, display);
        const size = { w: info.screen.width, h: info.screen.height };
        return visualCheck(target, { project: input.project!, name: input.name!, update: input.update, threshold: input.threshold, require_baseline: input.require_baseline, context: input.context },
          { model: info.model, os: info.os, api: info.api_level, size, display }, ctx.signal);
      }
      case "perf": {
        const { measureScroll } = await import("../domains/perf.js");
        const { stepAction } = await import("../domains/uibatch.js");
        const gestures = input.steps?.map((s) => {
          invariant(["swipe", "fling", "drag", "scroll"].includes(s.op), "INVALID_INPUT", `perf steps take gestures (swipe/fling/drag/scroll), not ${s.op}`);
          invariant(!s.to && (!s.selector || s.op === "scroll"), "INVALID_INPUT", "perf swipe/fling/drag require coordinates; scroll accepts selector");
          return stepAction(s);
        });
        const screen = await screenSize();
        return measureScroll(target, { gestures, repeat: input.repeat, bundle: input.bundle, selector: input.selector, screen }, ctx.signal);
      }
      case "record_start": return media.startRecording(target, ctx.signal);
      case "record_stop": return media.stopRecording(target, { discard: input.discard, external: input.external, save_path: input.save_path }, ctx.signal);
      case "record_status": return media.recordingStatus(target, ctx.signal);
      case "test_start": {
        invariant(input.plan, "INVALID_INPUT", "plan is required");
        invariant(!input.module || input.project, "INVALID_INPUT", "module requires project");
        let bundle = input.bundle, ability: string | undefined, module: string | undefined;
        if (input.project) {
          const { inspectProject, deviceAbility } = await import("../domains/project.js");
          const project = inspectProject(input.project);
          invariant(project.bundleName && (!bundle || bundle === project.bundleName), "INVALID_INPUT", "A project test requires the project bundle");
          bundle ??= project.bundleName;
          ({ ability, module } = await deviceAbility(project, target, ctx.signal, input.module));
        }
        invariant(!input.fresh_start || input.window === undefined && input.display === undefined, "INVALID_INPUT", "fresh_start chooses its own window and display");
        return (await uitest()).startTest(target, { screenshots: input.screenshots, limit: input.limit, plan: input.plan, bundle, ability, module, fresh_start: input.fresh_start,
          scope: { window: input.window, display: await inputDisplay(), bundle } }, ctx.signal);
      }
      case "test_step": {
        invariant(binding, "INVALID_INPUT", "test_id is required");
        if (input.op) validateActionScope(scope);
        const display = await inputDisplay();
        const assert = input.visible || input.hidden ? { visible: input.visible, hidden: input.hidden, timeout_ms: input.timeout_ms } : undefined;
        return (await uitest()).testStep(binding, { capture: input.capture, limit: input.limit, checklist_item: input.checklist_item, description: input.description, uri: input.uri, command: input.op ? { ...input, op: input.op, timeout_ms: undefined } : undefined, assert, scope: { ...scope, display } }, ctx.signal);
      }
      case "review": {
        invariant(binding, "INVALID_INPUT", "test_id is required");
        invariant((input.window === undefined || input.window === binding.scope?.window) &&
          (input.display === undefined || input.display === (binding.scope?.display ?? 0)), "CONFLICT", "Use the original test window and display");
        return (await uitest()).review(binding, input, ctx.signal);
      }
      case "screenshot": {
        const shot = await media.screenshot(target, { format: input.format, width: input.width, display: await inputDisplay(), save_path: input.save_path }, ctx.signal);
        return { artifact_id: shot.artifact_id, image_size: shot.image_size, bytes: shot.bytes,
          ...(shot.saved ? { saved: shot.saved } : {}), _image: { data: shot.data, mime: shot.mime } };
      }
      case "observe": {
        if (input.smart) {
          const { session_id, refs, limit, depth, interactive, bundle } = input;
          const request = { target, session_id, refs, limit, depth, interactive, bundle, frame_mode: input.frame_mode };
          const session = await import("../domains/ui-session.js");
          if (session_id) return session.observeSession({ ...request, session_id },
            ctx.signal, input.wait !== undefined || !!input.request_key, input.smart === "auto");
          if (input.smart === "auto") {
            const controls = await session.observeControls(request, ctx.signal);
            if (controls) return controls;
          }
          return startAndWait("ui_frame", request, input.request_key, input.wait ?? FRAME_WAIT_MS, ctx.signal);
        }
        const display = await inputDisplay();
        const [nodes, shot] = await Promise.all([ui.dumpTree(target, ctx.signal, input.refs ? {} : { ...scope, display }), media.screenshot(target, { format: input.format, width: input.width, display }, ctx.signal)]);
        const { tree, ...summary } = ui.compactTree(nodes, { refs: input.refs ? ui.issueRefs(target, nodes) : undefined, interactive: input.interactive ?? true, limit: input.limit ?? 200, bundle: input.bundle, depth: input.depth });
        return { screenshot: shot.artifact_id, image_size: shot.image_size, elements: tree, nodes: nodes.length, ...summary,
          ...(display === undefined ? {} : { display }), _image: { data: shot.data, mime: shot.mime } };
      }
      case "tree":
      case "find":
      case "assert": {
        const timeout = input.timeout_ms ?? (input.action === "assert" ? 5000 : undefined);
        const read = async (signal: AbortSignal, timeoutMs?: number) => {
          if (input.action === "tree") {
            const all = await ui.dumpTree(target, signal, input.refs ? {} : { ...scope, all_windows: input.all_windows });
            const refs = input.refs ? ui.issueRefs(target, all) : undefined;
            const nodes = input.node ? ui.subtree(all, input.node) : all;
            if (input.node && !nodes.length) return { nodes: 0, tree: "", hint: `No component with id/key ${input.node}; call ui tree to list ids` };
            return { nodes: nodes.length, ...ui.compactTree(nodes, { refs, interactive: input.interactive ?? true,
              limit: input.limit, offset: input.offset ?? 0, bundle: input.bundle, depth: input.depth }) };
          }
          if (input.action === "find") return input.selectors
            ? ui.findOnSnapshot(target, input.selectors, input, signal)
            : ui.findElements(target, input.selector!, { ...input, timeout_ms: timeoutMs }, signal);
          const selector = input.visible ?? input.hidden;
          invariant(selector, "INVALID_INPUT", "Pass visible or hidden selector");
          // A session assertion must see the whole screen to rule out a different foreground app.
          const verdict = await ui.waitFor(target, selector, input.visible ? "visible" : "hidden", timeoutMs!, signal,
            input.session_id ? { foregroundBundle: input.bundle ?? selector.bundle } : { scope });
          return verdict.passed || "hint" in verdict ? verdict : { ...verdict, hint: "Not satisfied: call ui observe to inspect the screen" };
        };
        return input.session_id ? (await import("../domains/ui-session.js")).readSession(input.session_id, target, timeout, ctx.signal, read)
          : read(ctx.signal, timeout);
      }
      case "act": {
        const actionStarted = performance.now();
        invariant(input.op || input.steps, "INVALID_INPUT", "Pass op or steps");
        invariant(!(input.op && input.steps), "INVALID_INPUT", "Pass either op (one action) or steps (several), not both");
        invariant(!input.save_flow || input.assert, "INVALID_INPUT", "save_flow needs an assert that proves the goal was reached");
        const batch = await import("../domains/uibatch.js");
        if (input.op) batch.validateBatchSteps([{ ...input, op: input.op, ...(input.ref !== undefined ? { x: 0, y: 0 } : {}) }]);
        else if (input.steps && input.frame_id) batch.validateBatchSteps(input.steps);
        const queued = uiActionJob(input);
        invariant(!input.smart || !queued, "INVALID_INPUT", "Use the existing long press or extended scroll job without smart mode");
        invariant(!input.cpu_session || input.steps && !queued, "INVALID_INPUT", "cpu_session requires synchronous UI steps");
        invariant(queued || input.wait === undefined && input.request_key === undefined, "INVALID_INPUT", "wait and request_key on act require timed long_click or container scroll");
        if (queued && !ctx.fromJob) {
          const { wait, request_key, ...jobInput } = input;
          return startAndWait(queued, { ...jobInput, target }, request_key, wait, ctx.signal);
        }
        let size: ReturnType<typeof screenSize> | undefined;
        const readScreen = () => size ??= screenSize();
        const flows = await import("../domains/flows.js");
        const recording = await flows.prepareRecording(target, input.steps ?? [{ op: input.op!, keys: input.keys, selector: input.selector }],
          !!(input.save_flow || input.learn_flow), input.window !== undefined || input.ref !== undefined);
        invariant(!binding || !recording, "CONFLICT", "Complete the active flow recording before a linked test");
        if (input.steps || input.smart) {
          let app;
          const saveProject = input.save_flow && await flows.requireNewFlow(input.save_flow.project, input.save_flow.id);
          const save = input.save_flow ?? input.learn_flow;
          if (save) {
            const { inspectProject, deviceAbility } = await import("../domains/project.js");
            const project = inspectProject(saveProject ?? save.project);
            invariant(project.bundleName, "PROJECT_INVALID", "bundleName missing");
            app = { bundleName: project.bundleName, ...await deviceAbility(project, target, ctx.signal, save.module) };
          }
          const steps = input.steps ?? [batchStepSchema.parse(Object.fromEntries(
            Object.entries(input).filter(([name]) => Object.hasOwn(batchStepSchema.shape, name))))];
          const learning = input.learn_flow && await (await import("../domains/flow-learning.js"))
            .prepareLearning(input.learn_flow, target, app!, steps, input.assert!);
          const execute = (actions: typeof steps) => batch.runBatch(target, actions, {
            navigation: learning, manualSetup: input.manual_setup, checkpoints: input.checkpoints ?? (binding ? [steps.length - 1] : undefined),
            bundle: binding?.bundle, screenshots: input.screenshots ?? binding?.screenshots,
            assert: input.assert, selectors: input.selectors, treeLimit: input.limit, budgetMs: input.smart
              ? Math.max(0, SYNC_WAIT_MS - Math.ceil(performance.now() - actionStarted)) : SYNC_WAIT_MS }, ctx.signal);
          const perform = async (actions: typeof steps) => binding
            ? (await uitest()).testExecution(binding, input.checklist_item, "batch", () => execute(actions))
            : execute(actions);
          const run = async () => input.smart
            ? (await import("../domains/ui-session.js")).smartRun(target, learning ? { ...input, controlsOnly: true } : input, steps, ctx.signal, perform)
            : perform(steps);
          const { value: result, ...profile } = input.cpu_session
            ? await (await import("../domains/ark-debug.js")).profileUi(input.cpu_session, target, run, ctx.signal)
            : { value: await run() };
          const { executed, ...rest } = result;
          let recorded, saved;
          try {
            recorded = await flows.recordActions(recording, executed, readScreen);
            if (result.passed && input.save_flow && app) {
              const { id, name } = input.save_flow;
              const screen = executed.some(e => flows.recordsCoordinates(e.action, e.selector)) ? await readScreen() : undefined;
              saved = await flows.saveExecutedFlow(saveProject!, id, name ?? id, app, executed, input.assert!, screen, ctx.signal);
            }
          } catch (error) {
            ctx.signal.throwIfAborted();
            return { ...rest, ...profile, passed: false, recording_error: errorResult(error),
              hint: "Inspect the executed steps before retrying. The flow could not be recorded." };
          }
          const learned = await learning?.finish(result.passed && result.action_sent === true && result.effect_verified === true &&
            result.foreground_bundle === learning.bundle && executed.length === steps.length && !ui.automaticActions(result).length, ctx.signal);
          const repeat = learned || saved || recorded || !result.passed || executed.length !== steps.length || input.ref || input.frame_id || ui.automaticActions(result).length
            ? breakPath(target) : repeatHint(target, result.foreground_bundle, executed);
          const presentation = await presentFrames(result.frames, ctx.signal, "_image" in result || "prepare_frame" in result);
          const advice = !input.smart && !input.assert && !recording && !repeat && result.passed &&
            !ui.automaticActions(result).length && batchAdvice(target, result.foreground_bundle, steps);
          return {
            ...(advice && { hint: advice }),
            ...(learned && { learned_flow: learned }),
            ...(learned?.status === "saved" && { saved_flow: { saved: learned.id, steps: steps.length, variables: [] } }),
            effect_verified: false, ...rest, ...profile, ...recorded, ...presentation, ...(saved ? { saved_flow: saved } : {}), ...(repeat ? { suggest: repeat } : {}),
            ...("cpu_error" in profile && { passed: false, hint: "CPU capture failed. Inspect the executed steps before retrying." }),
            ...(!result.passed ? { hint: "test_error" in result && result.test_error
              ? "Inspect test_error, action_sent and progress. Use test_finish preview=true for saved steps. Do not repeat input to recover evidence."
              : learned && "pending" in result && result.pending
              ? "Learning interrupted. Inspect the current page with ui tree/find/assert, then stop this session. Verify remaining keys in the source or tree. Do not resume or repeat completed input. A shorter path cannot save the full route."
              : learned && result.action_sent === false && result.failed_step !== undefined
              ? "No input sent. Check the focused UITest tree. ArkUI .id() is key; id is a separate UITest attribute. Use only a unique stable control and inspect any blocker."
              : input.assert?.hidden && result.assert && !result.error && !result.observation_error
              ? "The earlier page may remain in the tree. Check a unique visible control in the new page or use within. Do not repeat input. If the goal was wrong, stop the session before planning the remaining steps."
              : "pending" in result && result.pending
              ? "Inspect pending, progress and the UI. Stop at consent. After verified session resume, continue with the same session_id and complete original plan. Never resend a slice."
              : input.frame_id && result.error?.code === "UI_FRAME_STALE" && "action_sent" in result && result.action_sent === false
              ? ("frame" in result && result.frame
                ? "No gesture sent. Locate the target again on the attached new frame. Discard the old coordinates."
                : "No gesture sent. Use ui observe smart=frame with the same session_id. Locate the target again. Do not reuse old coordinates.")
              : result.error?.code === "UI_OBSERVATION_FAILED" ? "Observation failed. Inspect action_sent and the UI before repeating any action."
              : result.stopped_at !== undefined ? `Time budget of one call used up: call again with steps from index ${result.stopped_at}`
              : result.failed_step !== undefined ? "Inspect the failed step and current UI before continuing. Do not repeat completed actions." : "The final assert failed: check after/visible" } : {}),
          };
        }
        const display = await inputDisplay();
        const consent = input.ref !== undefined || input.manual_setup ? { nodes: undefined, accepted: [] as { text: string; kind: string }[] } : await ui.acceptAgreements(target, ctx.signal, undefined, 0, display);
        const fail = (error: unknown, attempted: boolean): never => {
          breakPath(target);
          const failure = errorResult(error);
          const sent = attempted ? batch.failedDispatch(failure.details) : false;
          const setup = ui.automaticActions(consent.accepted, failure.details);
          throw new ToolError(failure.code, failure.message, { ...failure.details, ...ui.automaticResult(setup),
            action_sent: sent === null ? null : sent || setup.length > 0 }, failure.hint, failure.retryable);
        };
        const referenced = input.ref !== undefined ? await ui.consumeRef(target, input.ref, ctx.signal) : undefined;
        const { action, resolved, nodes } = referenced
          ? { action: batch.stepAction({ ...input, op: input.op! }, ui.center(referenced.node)), resolved: ui.describe(referenced.node), nodes: referenced.nodes }
          : await batch.buildAction({ ...input, op: input.op!, display }, target, ctx.signal, consent.nodes).catch(e => fail(e, false));
        const view = { window: input.window, display };
        const before = input.diff !== false || input.verify_change ? nodes ?? await ui.dumpTree(target, ctx.signal, view).catch(e => fail(e, false)) : undefined;
        if (action.action === "scroll_start" || action.action === "scroll_end" || action.action === "scroll_find")
          action.deadline = actionStarted + (action.timeoutMs ?? scrollBudget(action.action)!);
        const acted = Date.now();
        const observed: import("../domains/ui.js").ActionObservation = { ...view, manualSetup: input.manual_setup, captureAfter: !!before,
          nodes: input.manual_setup || referenced || input.window !== undefined && (action.action === "input" || action.action === "clear_text") ? nodes : consent.nodes };
        const result = await ui.act(target, action, ctx.signal, !!referenced, observed).catch(e => fail(e, true));
        const sent = () => batch.dispatched(result) || consent.accepted.length > 0 || ui.automaticActions(result).length > 0;
        let after: ReturnType<typeof batch.screenDiff> | undefined;
        let final_tree: ReturnType<typeof batch.finalTree> | undefined;
        let foreground_bundle: string | undefined;
        if (before) {
          try {
            const deadline = Date.now() + (input.verify_change ? 3000 : 0);
            // A completed setup check already waited for the screen to settle. Reuse only
            // that exact frame. A wait or an unchanged first diff always requires a new dump.
            if (!observed.nodes && Date.now() - acted < 1000) await new Promise((r) => setTimeout(r, 400));
            for (;;) {
              ctx.signal.throwIfAborted();
              let nodes = observed.nodes;
              delete observed.nodes;
              if (!nodes) {
                nodes = await ui.dumpTree(target, ctx.signal, view);
                if (!referenced && !input.manual_setup) {
                  const post = await ui.acceptAgreements(target, ctx.signal, nodes, 0, display);
                  consent.accepted.push(...post.accepted);
                  if (post.accepted.length) nodes = view.window === undefined ? post.nodes ?? nodes : await ui.dumpTree(target, ctx.signal, view);
                }
              }
              after = batch.screenDiff(before, nodes);
              foreground_bundle = batch.sameApp(before, nodes);
              if (after.changed || Date.now() >= deadline) {
                if (input.limit) final_tree = batch.finalTree(nodes, input.limit);
                break;
              }
              await new Promise((r) => setTimeout(r, 300));
            }
          } catch (error) {
            invariant(false, "UI_OBSERVATION_FAILED", "Action completed but the subsequent screen comparison failed",
              { action_sent: sent(), action_completed: true, performed: result.performed, ...ui.automaticResult(consent.accepted, result), observation_error: errorResult(error) },
              "Inspect the UI before repeating this action");
          }
        }
        const executed = [{ action, selector: input.selector }];
        let recorded;
        try {
          if (!referenced) recorded = await flows.recordActions(recording, executed, readScreen);
        } catch (error) {
          ctx.signal.throwIfAborted();
          throw new ToolError("FLOW_RECORD_FAILED", "Action completed but recording failed",
            { action_sent: sent(), action_completed: true, performed: result.performed, cause: errorResult(error) });
        }
        const repeat = recorded || referenced || ui.automaticActions(consent.accepted, result).length
          ? breakPath(target) : repeatHint(target, foreground_bundle, executed);
        const advice = !recording && !referenced && !repeat && !ui.automaticActions(consent.accepted, result).length &&
          input.window === undefined && batchAdvice(target, foreground_bundle, [{ op: input.op!, selector: input.selector }]);
        return {
          ...(advice && { hint: advice }),
          ...result, action_sent: sent(), foreground_bundle, effect_verified: "scroll_match" in result && !!result.scroll_match || "text_observation" in result && result.text_observation === "matches",
          ...ui.automaticResult(consent.accepted, result), ...(resolved ? { element: resolved } : {}), ...(recorded ?? {}), ...(repeat ? { suggest: repeat } : {}),
          ...(after && input.diff !== false ? { after } : {}), ...(final_tree && { final_tree }),
          ...(after && input.verify_change ? { changed: after.changed, ...(!after.changed ? { hint: "Screen did not change: the target may be disabled, covered, or need a different gesture" } : {}) } : {}),
          ...(!after && sent() ? { note: "Action sent; verify with ui assert or observe" } : {}),
        };
      }
    }
  },
});

export const uiFlowTool = tool({
  name: "ui_flow",
  focused: "list(project,query) show(project,id) only. check: no smart/wait. Review restart,writes,vars. replay smart=auto. repair writes on replay only. migrate(project,ids?) previews. Approved review_sha256 writes. act steps+assert+save_flow.",
  title: "Reuse UI navigation flows",
  description: "Prefer replay smart=auto. migrate(project,id or ids?) previews offline. Same selection + review_sha256 writes only approved safe changes. grant only explicit user permissions. check(project,id?) validates selectors and inputs offline. Omit smart, wait, repair. Add id and target for the current screen. list(project), then show(project,id); inspect restart/attach and steps; supply required variables (input1). replay(project,target,id,variables); run smart=auto then_flow after launch. Save via ui act steps+assert+save_flow or record -> ui act -> stop(assert or discard=true). query ranks names/steps/assertions offline. <project>/.arkpilot/flows; delete(project,id). wait/request_key: replay only. repair=true promotes alternates; snapshot=true compares screens. UI consent/setup handling: inspect blockers before retrying.",
  schema: z.object({
    ...smartFields,
    ...testFields,
    action: z.enum(["list", "show", "check", "migrate", "record", "stop", "replay", "delete"]),
    project: fields.project,
    query: z.string().trim().min(1).max(256).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().nonnegative().optional(),
    target: fields.target,
    module: z.string().min(1).optional(),
    ids: z.array(z.string().regex(flowId)).min(1).max(100).optional(),
    review_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("migrate: preview first. Explicit approval to write ready files only."),
    id: z.string().regex(flowId).optional().describe("Flow id: 1-64 lowercase letters/digits/-/_; alphanumeric ends"),
    name: z.string().optional(),
    variables: z.record(z.string(), z.string()).optional().describe("replay: ${var} values; saved inputs are required/secret by default"),
    assert: assertSchema.optional().describe("stop: final assert required to save"),
    discard: z.boolean().optional(),
    manual_setup: z.boolean().optional().describe("replay only: disable auto setup, excludes grant"),
    repair: z.boolean().optional(),
    snapshot: z.boolean().optional().describe("replay: final comparison; first saves baseline"),
    request_key: fields.requestKey,
    wait: fields.wait,
  }),
  params: {
    migrate: ["project", "id", "ids", "review_sha256"],
    check: ["project", "id", "limit", "offset", "variables", "target"],
    list: ["project", "query", "limit", "offset"], show: ["project", "id"], delete: ["project", "id"],
    record: ["project", "target", "id", "name", "module"], stop: ["project", "target", "assert", "discard"],
    replay: ["project", "target", "id", "smart", "session_id", "grant", "variables", "manual_setup", "repair", "snapshot", "request_key", "wait", "test_id", "checklist_item"],
  },
  async handler(input, ctx) {
    const flows = await import("../domains/flows.js");
    switch (input.action) {
      case "migrate": return (await import("../domains/flow-migration.js")).migrateFlows(input, ctx.signal);
      case "check": {
        const target = input.target && await (await import("../domains/device.js")).resolveTarget(input.target, ctx.signal);
        return flows.checkFlows(input.project, { ...input, target }, ctx.signal);
      }
      case "list": return { ...flows.matchFlows(input.project, input.query, input.limit, undefined, input.offset), drafts: await flows.listDrafts(input.project) };
      case "show": invariant(input.id, "INVALID_INPUT", "id is required"); return flows.showFlow(input.project, input.id);
      case "delete": {
        invariant(input.id, "INVALID_INPUT", "id is required");
        return flows.deleteFlow(input.project, input.id);
      }
      case "record": {
        invariant(input.id, "INVALID_INPUT", "id is required");
        const { inspectProject, deviceAbility } = await import("../domains/project.js");
        const { resolveTarget } = await import("../domains/device.js");
        const project = inspectProject(input.project);
        invariant(project.bundleName, "PROJECT_INVALID", "bundleName missing");
        const target = await resolveTarget(input.target, ctx.signal);
        const main = await deviceAbility(project, target, ctx.signal, input.module);
        return flows.startRecording(input.project, target, input.id, input.name ?? input.id, { bundleName: project.bundleName, module: main.module, ability: main.ability });
      }
      case "stop": {
        invariant(!!input.discard !== !!input.assert, "INVALID_INPUT", "Choose a final assert to save the recording or discard=true to remove it");
        const { resolveTarget } = await import("../domains/device.js");
        let target = input.target;
        if (input.discard && !target) {
          const drafts = await flows.listDrafts(input.project);
          invariant(drafts.length === 1, drafts.length ? "DEVICE_AMBIGUOUS" : "NOT_FOUND", "Choose a draft target from ui_flow list", { drafts });
          target = drafts[0]!.target;
        }
        return flows.stopRecording(input.discard ? target! : await resolveTarget(target, ctx.signal), { project: input.project, assert: input.assert, discard: input.discard }, ctx.signal);
      }
      case "replay":
        invariant((!!input.smart || !input.grant && !input.session_id) && !(input.grant && input.manual_setup), "INVALID_INPUT", "Smart grants require smart mode and exclude manual_setup");
        invariant(input.id, "INVALID_INPUT", "id is required");
        invariant(input.test_id || input.checklist_item === undefined, "INVALID_INPUT", "checklist_item requires test_id");
        let test;
        if (input.test_id) {
          invariant(input.smart === "auto" && !input.repair && !input.snapshot, "INVALID_INPUT", "For a test replay use smart=auto without snapshot or repair");
          const t = await import("../domains/uitest.js");
          const s = await t.testBinding(input.test_id);
          const { bundle, checklist_item } = t.linkedApp(s, input.checklist_item);
          invariant(!input.target || input.target === s.target, "CONFLICT", "UI test belongs to another device");
          invariant(!input.grant || input.grant.bundle === bundle, "CONFLICT", "Grant belongs to another test app");
          test = { target: s.target, bundle, checklist_item };
        }
        const revision = flows.prepareReplay(input.project, input.id, input.variables, undefined, undefined, test?.bundle);
        return startAndWait("flow_replay", { project: input.project, target: test?.target ?? input.target, id: input.id,
          ...(test && { test_id: input.test_id, checklist_item: test.checklist_item }),
          _flow_hash: revision, smart: input.smart, session_id: input.session_id, grant: input.grant,
          variables: input.variables ?? {}, manual_setup: input.manual_setup, repair: input.repair ?? false,
          snapshot: input.snapshot ?? false }, input.request_key, input.wait ?? 5000, ctx.signal);
    }
  },
});
