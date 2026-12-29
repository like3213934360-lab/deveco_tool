import { setTimeout as delay } from "node:timers/promises";
import { ToolError } from "../core/errors.js";
import type { UiNode } from "./ui.js";

const legal = /协议|隐私|条款|(?:阅读|用户|服务).{0,12}声明|privacy|terms(?: of (?:use|service))?|licen[cs]e|agreement/i;
const permission = /权限|授权|(?:访问|使用|获取|拍摄|录制|读取).{0,20}(?:相机|摄像头|麦克风|位置|照片|视频|音频|联系人|通讯录|文件)|permission|(?:access (?:to )?|use |read )(?:your |the )?(?:camera|microphone|location|photos|contacts|files)|\b(?:camera|microphone|location|photo|photos|contacts|file|files) access\b|take pictures|record (?:video|audio)/i;
const allow = /^(?:允许|始终允许|仅在使用(?:期间|中)(?:允许)?|使用(?:时|期间)允许|仅本次允许|仅此一次|授权|确认授权|allow|allow once|allow all|while using (?:the )?app|allow only while using (?:the )?app)$/i;
const denyAccess = /^(?:不允许|禁止|拒绝|不再允许|deny|don['’]t allow|do not allow)$/i;
const positive = /^(?:我(?:已阅读(?:并)?)?)?(?:同意|接受)(?:全部|协议|条款|并继续(?:使用)?|并使用|并开始|并进入|并启用|并授权)?$|^(?:i )?(?:agree|accept)(?: (?:all|and continue|& continue|the terms|the agreement))?$|^(?:已阅读并同意|我已阅读并同意|i have read and agree)/i;
const negative = /不同意|拒绝|不接受|取消|暂不|以后|disagree|decline|reject|cancel|later|not now/i;
const consequential = /购买|支付|订阅|扣款|转账|删除|清空|purchase|pay(?:ment)?|subscribe|transfer|delete|erase/i;

function controlLookup(nodes: UiNode[]) {
  let byIndex: Map<number, UiNode> | undefined;
  return (node: UiNode) => {
    let current: UiNode | undefined = node;
    for (let depth = 0; current && depth < 5; depth++) {
      if (/Input|TextArea|Search/i.test(current.type)) return;
      if (/Button|Checkbox|CheckBox|Toggle|Switch/i.test(current.type) || current.clickable === true) return current;
      if (current.parent === null) return;
      byIndex ??= new Map(nodes.map(n => [n.i, n]));
      current = byIndex.get(current.parent);
    }
  };
}

const visibleNodes = (nodes: UiNode[]) => nodes.filter((n) => !n.covered_by && n.visible !== false && n.rect && n.rect.x2 > n.rect.x1 && n.rect.y2 > n.rect.y1);

// Some permission settings expose the choice label separately from the selected
// row or radio control. Keep a denial even when the label has no state of its own.
function selectedDenial(nodes: UiNode[]) {
  const denials = nodes.filter(n => denyAccess.test(n.text.trim()));
  if (!denials.length) return false;
  return nodes.some(n => (n.checked || n.selected) && denials.some(label =>
    n.i === label.i || n.i === label.parent || n.parent === label.i ||
    label.parent !== null && label.parent === n.parent && /Radio|CheckBox|Switch|Toggle/i.test(n.type)));
}

/** Consent meaning + legal context in the same window; no application name or fixed ids. */
export function agreementAction(nodes: UiNode[], visible = visibleNodes(nodes)) {
  const control = controlLookup(nodes);
  const candidates = visible.filter((n) => (positive.test(n.text.trim()) || allow.test(n.text.trim())) && !negative.test(n.text) && !consequential.test(n.text));
  const continuations = visible.filter((n) => /^(?:继续|开始使用|进入应用|continue|next|get started)$/i.test(n.text.trim()));
  candidates.push(...continuations.filter((n) => visible.some((c) => c.window === n.window && c.bundle === n.bundle && control(c)?.checked === true && positive.test(c.text.trim()) && legal.test(c.text))));
  candidates.sort((a, b) => Number(b.focused === true) - Number(a.focused === true));
  for (const candidate of candidates) {
    const sameWindow = visible.filter((n) => n.window === candidate.window && n.bundle === candidate.bundle);
    const context = allow.test(candidate.text.trim()) ? permission : legal;
    if (context === permission && selectedDenial(sameWindow)) continue;
    if (!sameWindow.some((n) => n.i !== candidate.i && context.test(n.text) && n.text.length >= 8) && !(typeof control(candidate)?.checked === "boolean" && legal.test(candidate.text))) continue;
    const button = control(candidate);
    if (!button || button.covered_by || button.visible === false || !button.rect) continue;
    const checkbox = /Checkbox|CheckBox|Toggle|Switch/i.test(button.type);
    if (checkbox && button.checked === true) continue;
    if (button.enabled === false) continue;
    return { node: button, text: candidate.text, kind: checkbox ? "check" : "accept" };
  }
  return undefined;
}

/** A grant is supplied by the caller for this task only. Never infer consent from the prompt. */
export interface TaskGrant {
  source: "user";
  bundle: string;
  permission: string;
  scope: "once" | "while_using" | "always";
  expires_at: number;
}

const scopes = {
  once: /^(?:仅本次允许|仅此一次|仅允许本次|本次允许|allow once|only this time)$/i,
  while_using: /^(?:仅?在?使用(?:该应用|此应用)?(?:时|期间|中)(?:允许)?|while using (?:the )?app|allow only while using (?:the )?app)$/i,
  always: /^(?:始终允许|总是允许|always allow|allow all the time)$/i,
};
const names = new Map([
  ["CAMERA", /相机|摄像头|拍摄|camera|take pictures/i],
  ["MICROPHONE", /麦克风|录音|microphone|record audio/i],
  ["LOCATION", /位置|定位|location/i],
  ["READ_CONTACTS", /联系人|通讯录|contacts/i],
  ["READ_IMAGEVIDEO", /相册|照片|图片|视频|photos|videos/i],
  ["READ_CALENDAR", /日历|calendar/i],
]);

type Decision = { allowed: true; node: UiNode } | { allowed: false; reason: string; window: string | null };

export function permissionDecision(nodes: UiNode[], grant?: TaskGrant, now = Date.now()): Decision | undefined {
  const visible = visibleNodes(nodes);
  // Changing USB mode can revoke the very link that owns a task. It is not
  // an app permission, even if the system reuses an "Allow" button.
  const connection = visible.find(n =>
    /(?:^|\.)usb(?:dialog|manager)(?:ui)?$/i.test(n.bundle ?? "") ||
    /(?:^|\.)(?:systemui|sceneboard|securitydialog)$/i.test(n.bundle ?? "") &&
    /usb/i.test(n.text) && /调试|连接方式|文件传输|用途|debugging|use usb for|connection mode|file transfer/i.test(n.text));
  if (connection) return { allowed: false, reason: "connection_prompt", window: connection.window };
  const promptWindow = (n: UiNode) => /(?:permissionmanager|permissiondialog|securitydialog|grantpermission)/i.test(n.bundle ?? "");
  const option = (n: UiNode) => allow.test(n.text.trim()) || Object.values(scopes).some(r => r.test(n.text.trim()));
  const options = visible.filter(n => option(n) && visible.some(p =>
    p.window === n.window && p.bundle === n.bundle && (permission.test(p.text) || denyAccess.test(p.text.trim()))));
  const candidate = visible.find(promptWindow) ?? options[0];
  if (!candidate) {
    const setup = setupCandidate(nodes);
    if (setup && setup.kind !== "onboarding") return { allowed: false, reason: "manual_consent", window: setup.window };
    return;
  }
  const block = (reason: string): Decision => ({ allowed: false, reason, window: candidate.window });
  const peers = visible.filter(n => n.window === candidate.window && n.bundle === candidate.bundle);
  if (!grant || grant.source !== "user") return block("explicit_grant_required");
  if (grant.expires_at <= now || grant.expires_at > now + 600_000) return block("grant_expired_or_out_of_range");
  if (!candidate.window || !candidate.bundle || selectedDenial(peers)) return block("unknown_window_or_prior_denial");
  if (visible.some(n => (promptWindow(n) || options.includes(n)) &&
      (n.window !== candidate.window || n.bundle !== candidate.bundle))) return block("multiple_windows");

  // The label in system chrome is not a package identity. Require independent requester metadata.
  const requesters = new Set(peers.flatMap(n => [n.attributes?.requestingBundle, n.attributes?.requestBundleName])
    .filter((name): name is string => typeof name === "string" && !!name));
  // Guessing that a prompt is sensitive is conservative. Allowing an app
  // to assert another app's identity requires a known system dialog.
  if (!/^com\.(?:ohos|huawei)\.(?:permissionmanager|permissiondialog|securitydialog|grantpermission)$/.test(candidate.bundle))
    requesters.add(candidate.bundle);
  if (requesters.size !== 1 || !requesters.has(grant.bundle)) return block("requester_unverified");
  const prompt = peers.filter(n => !option(n) && !denyAccess.test(n.text.trim())).map(n => n.text).join(" ");
  const permissions = [...names].filter(([, pattern]) => pattern.test(prompt)).map(([name]) => "ohos.permission." + name);
  const declared = peers.flatMap(n => [n.attributes?.permissionName, n.attributes?.requestPermission]).filter(Boolean);
  if (consequential.test(prompt) || legal.test(prompt) || sensitiveSetup.test(prompt) ||
      permissions.length !== 1 || permissions[0] !== grant.permission || declared.some(v => v !== grant.permission) ||
      /(?:以及|和|、|及其他|其他权限|\band\b|\bor\b|[+&]|文件|通讯记录|蓝牙|通知|files|bluetooth|notifications)/i.test(prompt))
    return block("permission_unverified_or_expanded");
  const control = controlLookup(nodes);
  const buttons = new Set(peers.filter(n => scopes[grant.scope].test(n.text.trim())).map(control).filter(Boolean));
  const node = [...buttons][0];
  if (buttons.size !== 1 || !node?.rect || node.enabled === false || node.covered_by || node.visible === false ||
      node.window !== candidate.window || node.bundle !== candidate.bundle || !node.clickable && !/Button/i.test(node.type))
    return block("scope_or_button_unverified");
  if (peers.some(label => (option(label) || denyAccess.test(label.text.trim())) &&
      !scopes[grant.scope].test(label.text.trim()) && control(label) === node)) return block("ambiguous_button");
  return { allowed: true, node };
}

export interface AutomaticAction { text: string; kind: string }
export interface AutomaticResult {
  agreements_accepted?: AutomaticAction[];
  onboarding_completed?: AutomaticAction[];
}
type AutomaticSource = AutomaticAction[] | AutomaticResult | undefined;
export function automaticActions(...sources: AutomaticSource[]): AutomaticAction[] {
  return sources.flatMap((source) => Array.isArray(source) ? source : [...(source?.agreements_accepted ?? []), ...(source?.onboarding_completed ?? [])]);
}
export function automaticResult(...sources: AutomaticSource[]): AutomaticResult {
  const actions = automaticActions(...sources);
  const agreements = actions.filter((a) => a.kind !== "onboarding"), onboarding = actions.filter((a) => a.kind === "onboarding");
  return { ...(agreements.length ? { agreements_accepted: agreements } : {}), ...(onboarding.length ? { onboarding_completed: onboarding } : {}) };
}

const onboarding = /^(?:欢迎使用|欢迎体验|首次使用|初次使用|初始设置|初始化设置|设置向导|新手引导|新手教程|功能介绍|新功能介绍|了解新功能|快速入门|开始设置|welcome to|first[- ]time setup|initial setup|setup wizard|getting started|what[’']s new|feature tour|quick start)/i;
const setupChoice = /^(?:请)?选择.{0,24}(?:布局|外观|主题|语言|显示模式|导航方式|操作方式|使用方式)$|^(?:choose|select) (?:your |a |the )?.{0,24}(?:layout|appearance|theme|language|display mode|navigation style)$/i;
const advance = /^(?:下一步|继续|完成|开始使用|立即体验|开始体验|进入应用|我知道了|知道了|next|continue|done|finish|get started|start using|got it)$/i;
const skip = /^(?:跳过|跳过引导|跳过介绍|skip|skip (?:tour|intro|tutorial))$/i;
const sensitiveSetup = /登录|登入|注册|密码|验证码|付款|银行卡|人脸|指纹|login|log in|sign (?:in|up)|password|verification code|credit card|face recognition|fingerprint/i;

/** Setup semantics + controls in one window. Preserve defaults; never invent a preference. */
export function onboardingAction(nodes: UiNode[], visible = visibleNodes(nodes)) {
  const control = controlLookup(nodes);
  for (const title of visible.filter((n) => n.text.length <= 100 && !/Input|TextArea|Search/i.test(n.type) && (onboarding.test(n.text.trim()) || setupChoice.test(n.text.trim())))) {
    const window = visible.filter((n) => n.window === title.window && n.bundle === title.bundle);
    if (window.some((n) => consequential.test(n.text) || sensitiveSetup.test(n.text) || legal.test(n.text) || permission.test(n.text) || /Input|TextArea|Search/i.test(n.type))) continue;
    const choices = window.filter((n) => /Radio|Checkbox|CheckBox|Toggle|Switch|Select$/i.test(n.type));
    const selected = choices.filter((n) => n.checked === true || n.selected === true);
    // Radio groups and selects require an existing default. Unchecked switches remain untouched.
    if (choices.some((n) => /Radio|Select$/i.test(n.type)) && !selected.length) continue;
    if (setupChoice.test(title.text.trim()) && !selected.length) continue;
    const buttons = window.filter((n) => advance.test(n.text.trim()) || skip.test(n.text.trim()))
      .map((n) => ({ label: n.text, node: control(n) }))
      .filter((v) => v.node?.rect && v.node.visible !== false && v.node.enabled !== false);
    const unique = [...new Map(buttons.map((v) => [v.node!.i, v])).values()];
    // Prefer an explicit skip for an informational tour; never skip a choice page.
    const candidates = !choices.length && !setupChoice.test(title.text.trim()) && unique.some((v) => skip.test(v.label.trim()))
      ? unique.filter((v) => skip.test(v.label.trim())) : unique.filter((v) => advance.test(v.label.trim()));
    if (candidates.length !== 1) continue;
    const button = candidates[0]!;
    return { node: button.node!, text: `${title.text}: ${button.label}${selected.length ? ` (${selected.map((n) => n.text).filter(Boolean).join(", ")})` : ""}`, kind: "onboarding" };
  }
  return undefined;
}

/** A candidate in the current observation, never a claim that it caused a failure. */
export function setupCandidate(nodes: UiNode[]) {
  const visible = visibleNodes(nodes);
  const candidate = agreementAction(nodes, visible) ?? onboardingAction(nodes, visible);
  if (!candidate) {
    // A short policy link and opposing choices can explain a blocked first run.
    // This looser signal is for inspection only. Never use it to authorize a tap.
    for (const title of visible.filter(n => permission.test(n.text) && n.text.trim().length <= 100)) {
      const peers = visible.filter(n => n.bundle === title.bundle && n.window === title.window);
      if (peers.some(n => allow.test(n.text.trim())) && peers.some(n => denyAccess.test(n.text.trim())))
        return { kind: "permission", node: title.i, window: title.window };
    }
    const choices = visible.filter(n => positive.test(n.text.trim()));
    if (!choices.length) return;
    const control = controlLookup(nodes);
    for (const choice of choices) {
      const button = control(choice);
      if (!button) continue;
      const peers = visible.filter(n => n.bundle === choice.bundle && n.window === choice.window);
      if (peers.some(n => legal.test(n.text)) && peers.some(n => negative.test(n.text) && control(n)))
        return { kind: "agreement", node: button.i, window: button.window };
    }
    return;
  }
  const kind = candidate.kind === "onboarding" ? "onboarding" : allow.test(candidate.text.trim()) ? "permission" : "agreement";
  return { kind, node: candidate.node.i, window: candidate.node.window };
}

/** Bounded automatic handling. A sent click is never retried against an unchanged page. */
export async function resolveAgreements(initial: UiNode[], io: { read: (delayMs?: number) => Promise<UiNode[]>; click: (node: UiNode) => Promise<void>; settleMs?: number; ready?: (nodes: UiNode[]) => boolean; agreements?: boolean; onboarding?: boolean }, signal?: AbortSignal) {
  let nodes = initial;
  let previous = "", transitionDeadline = 0, pendingReads = 0;
  const accepted: AutomaticAction[] = [], sent = new Set<string>();
  const deadline = Date.now() + Math.min(io.settleMs ?? 0, 1500);
  const decide = () => {
    if (io.agreements === false && io.onboarding === false) return;
    const visible = visibleNodes(nodes);
    return (io.agreements !== false ? agreementAction(nodes, visible) : undefined) ?? (io.onboarding !== false ? onboardingAction(nodes, visible) : undefined);
  };
  const blocked = (kind: string, message: string) => new ToolError(kind === "onboarding" ? "UI_ONBOARDING_BLOCKED" : "UI_AGREEMENT_BLOCKED", message, { ...automaticResult(accepted) });
  for (let i = 0; i < 8;) {
    signal?.throwIfAborted();
    const decision = decide();
    if (!decision) {
      // Initial IME setup can arrive after the normal settle window. Reobserve only
      // while no editor has focus, within the same duplicate-click guard.
      const remaining = deadline - Date.now();
      if (remaining <= 0 && (!io.ready || io.ready(nodes) || pendingReads++ >= 2)) return { nodes, accepted };
      // Keep the original observation window without sleeping past it on slower links.
      nodes = await io.read(remaining > 0 ? Math.min(500, remaining) : 500);
      continue;
    }
    const page = nodes.filter((n) => n.window === decision.node.window && n.bundle === decision.node.bundle && n.visible !== false && (n.text || n.checked !== null || n.selected !== null))
      .map((n) => [n.type, n.text, n.checked, n.selected]);
    const fingerprint = JSON.stringify([decision.node.bundle, decision.node.window, decision.node.id, decision.node.rect, decision.kind, page]);
    if (sent.has(fingerprint)) {
      // Read through a slow transition without resending its click. A cycle is a distinct failure.
      if (fingerprint !== previous || Date.now() >= transitionDeadline)
        throw blocked(decision.kind, "Page is unchanged or cyclic after an automatic click; no duplicate click was sent");
      await delay(100, undefined, { signal });
      nodes = await io.read();
      continue;
    }
    sent.add(fingerprint);
    await io.click(decision.node);
    previous = fingerprint;
    transitionDeadline = Date.now() + 1500;
    i++;
    accepted.push({ text: decision.text.slice(0, 200), kind: decision.kind });
    nodes = await io.read();
  }
  const remaining = decide();
  if (remaining) throw blocked(remaining.kind, "Automatic UI chain exceeded eight decisions");
  return { nodes, accepted };
}
