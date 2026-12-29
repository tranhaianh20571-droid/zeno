/**
 * ASR 日志与错误消息脱敏（工单 04 §2.6：voiceInputApiKey 掩码存盘绝不落日志）。
 *
 * 只做字符串替换，不解析结构化日志；调用方在写日志/错误 detail 之前必须经过这里。
 */

export const REDACTED_VALUE = "[REDACTED]";

/**
 * 移除文本中的显式密钥以及常见凭据形态（Bearer / sk-xxx / api_key=...）。
 * 空密钥与空白密钥会被忽略，不会把整段文本误替换。
 */
export function redactSecrets(
  text: string,
  secrets: readonly (string | null | undefined)[] = [],
): string {
  if (!text) return text;
  let result = text;
  for (const raw of secrets) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    result = result.split(trimmed).join(REDACTED_VALUE);
    if (raw !== trimmed) result = result.split(raw).join(REDACTED_VALUE);
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed) result = result.split(encoded).join(REDACTED_VALUE);
  }
  result = result.replace(/Bearer\s+[^\s"',;]+/gi, `Bearer ${REDACTED_VALUE}`);
  result = result.replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, REDACTED_VALUE);
  result = result.replace(
    /(api[_-]?key|authorization)(["']?\s*[:=]\s*["']?)([^"'\s,;}]+)/gi,
    `$1$2${REDACTED_VALUE}`,
  );
  return result;
}
