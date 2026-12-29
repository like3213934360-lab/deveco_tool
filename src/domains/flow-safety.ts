import type { Selector } from "./selectors.js";

// A conservative veto, not an inference that an unlabelled button is safe.
// Learning additionally requires a caller declaration, stable keys and live evidence.
const sideEffect = /(?:^|[^a-z])(?:accept|agree|allow|approve|authorize|buy|cancel|checkout|clear|confirm|create|delete|deny|disable|download|enable|erase|grant|install|login|logout|order|pay|payment|permission|post|publish|purchase|register|remove|reset|save|send|share|signin|signout|submit|subscribe|switch|sync|toggle|transfer|uninstall|upload|write)(?:$|[^a-z])|同意|允许|接受|授权|拒绝|删除|移除|清空|重置|提交|保存|发送|发布|支付|付款|购买|下单|订阅|登录|退出|注册|转账|分享|下载|上传|安装|卸载|启用|禁用|确认|确定|开关/i;

export function unsafeTap(s: Pick<Selector, "type" | "key" | "id" | "text" | "description" | "checkable" | "checked">) {
  return s.checkable || s.checked !== undefined || /check(box)?|switch|toggle|radio|input|textarea|slider|picker|webview/i.test(s.type ?? "") ||
    [s.key, s.id, s.text, s.description].some(value => value && sideEffect.test(value.normalize("NFKC").replace(/([a-z])([A-Z])/g, "$1 $2")));
}
