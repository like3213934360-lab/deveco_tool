import { isDeepStrictEqual } from "node:util";
import type { Flow } from "./flows.js";
import type { Selector } from "./selectors.js";

// A conservative veto, not an inference that an unlabelled button is safe.
// Learning additionally requires a caller declaration, stable keys and live evidence.
const sideEffect = /(?:^|[^a-z])(?:accept|add\s+to\s+cart|agree|allow|apply\s+changes|approve|authorize|buy|cancel|checkout|clear|close\s+account|confirm|deactivate|create|delete|deny|disable|download|enable|erase|grant|install|log\s*(?:in|out)|order|pay|payment|permission|post|publish|purchase|recharge|register|remove|renew|reset|save|send|share|sign\s*(?:in|out|up)|submit|subscribe|switch|sync|toggle|transfer|uninstall|unsubscribe|upload|write)(?:$|[^a-z])|同意|允许|接受|授权|拒绝|删除|移除|清空|清除|注销|销户|取消订单|加入购物车|立即结算|扣款|重置|提交|保存|发送|发布|支付|付款|购买|下单|订阅|续订|续费|充值|应用更改|登录|退出|注册|转账|分享|下载|上传|安装|卸载|启用|禁用|确认|确定|开关/i;

export function unsafeTap(s: Pick<Selector, "type" | "key" | "id" | "text" | "description" | "checkable" | "checked">) {
  return s.checkable || s.checked !== undefined || /check(box)?|switch|toggle|radio|input|textarea|slider|picker|webview/i.test(s.type ?? "") ||
    [s.key, s.id, s.text, s.description].some(value => value && sideEffect.test(value.normalize("NFKC")
      .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_:.-]+/g, " ")));
}

export const stableId = (s: string) => /^[a-z_][\w.:-]{0,79}$/i.test(s) && !/\d{5}|[a-f0-9]{16}|password|secret|token|credential/i.test(s);

export function stableSelector(s: Selector | undefined, bundle: string): s is Selector {
  return !!s && !!s.key !== !!s.id && (s.bundle === undefined || s.bundle === bundle) &&
    [s.key, s.id, s.within, s.type].every(value => value === undefined || stableId(value)) &&
    (!s.state || ["visible", "actionable"].includes(s.state)) &&
    Object.keys(s).every(key => ["key", "id", "type", "within", "bundle", "enabled", "clickable", "state"].includes(key));
}

export function anchorIdentity(selector: Selector, bundle: string): Selector {
  return selector.key ? { key: selector.key, bundle } : { id: selector.id, bundle };
}

export function validNavigation(flow: Flow) {
  const bundle = flow.app.bundleName, goal = flow.assert?.visible;
  return flow.navigation?.anchors.length === flow.steps.length && flow.start.mode === "attach" &&
    !Object.keys(flow.variables).length && stableSelector(goal, bundle) && !flow.assert?.alternates &&
    flow.steps.some(step => step.action === "tap") && flow.steps.every(step =>
      stableSelector(step.selector, bundle) && (step.action === "waitVisible" || step.action === "tap" && !unsafeTap(step.selector)) &&
      Object.keys(step).every(k => ["id", "action", "selector", "timeoutMs"].includes(k))) &&
    isDeepStrictEqual(flow.requires, [{ visible: flow.steps[0]!.selector }, { hidden: anchorIdentity(goal, bundle) }]);
}
