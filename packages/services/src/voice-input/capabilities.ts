/**
 * 浏览器安全的能力提示辅助（工单 04 §2.6「无流式能力时 UI 明确安全抢跑不可用」）。
 * 只做纯判断，不依赖 Host 实现。
 */
import type { VoiceInputCapabilities } from "./contract.js";

export type VoiceInputEarlyActionHint = "available" | "unavailable-non-streaming";

/**
 * UI 降级提示判据：只有流式且声明支持安全抢跑时才可用；
 * 非流式 HTTP ASR 返回 unavailable-non-streaming（说完后执行），不视为错误。
 */
export function resolveVoiceInputEarlyActionHint(
  capabilities: Pick<VoiceInputCapabilities, "streaming" | "earlyActionSupported"> | null | undefined,
): VoiceInputEarlyActionHint {
  return capabilities?.streaming === true && capabilities.earlyActionSupported === true
    ? "available"
    : "unavailable-non-streaming";
}

export function isVoiceInputEarlyActionSupported(
  capabilities: Pick<VoiceInputCapabilities, "streaming" | "earlyActionSupported"> | null | undefined,
): boolean {
  return resolveVoiceInputEarlyActionHint(capabilities) === "available";
}
