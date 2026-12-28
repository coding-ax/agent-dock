/**
 * 空闲态 ACP 异步通知的共享常量与内容脱敏工具（Issue #160 阶段二）。
 *
 * 当底层 ACP Agent（如 Antigravity）在普通回合结束后、空闲长连接保持期间通过
 * `session/update` 推送后台异步任务的失败/完成通知时，用于跨层（acp-client ->
 * agent-runtime -> server -> web / lark / CLI）统一归属、隔离渲染与防重复推送。
 */

/** 空闲态 ACP 异步通知对应的 `RuntimeTurnEvent.taskOrigin` 标识。 */
export const ACP_ASYNC_UPDATE_ORIGIN = 'acp-async';

/** 空闲态 ACP 异步通知落库 `text` 事件的 `data.source` 标记。 */
export const ACP_IDLE_ASYNC_EVENT_SOURCE = 'acp_idle_async';

/**
 * 匹配运行时 `formatIdleAsyncTimelineMarkdown()` 写入时间线的后台通知标题头，
 * 供前端渲染紧凑通知卡与历史警告去重兜底复用，保持单一真源。
 */
export const idleAsyncNoticeHeaderPrefix = /^\s*(?:⚠️?|🔔)\s*\*\*后台任务(?:异常|完成|进展)通知\*\*(?:\s*\r?\n)+\s*/;

/** 剥离后台任务通知的 Markdown 标题头（保留正文）。 */
export function stripIdleAsyncNoticeHeader(text: string): string {
  if (!text) return '';
  return text.replace(idleAsyncNoticeHeaderPrefix, '').trim();
}

/**
 * 空闲态下底层 ACP CLI（如 codex-acp hook 告警、Node DeprecationWarning）通过
 * `agent_message_chunk` 旁路吐出的单行诊断前缀。仅匹配行首，不误伤正文内提及的 Warning。
 */
const IDLE_DIAGNOSTIC_WARNING_LINE_RE = /^(?:(?:⚠️?|⚠)\s*)?(?:(?:warning|warn|deprecationwarning|experimentalwarning)\s*:|\[(?:warning|warn)\]\s+|\(node:\d+\)\s+(?:\[[^\]]+\]\s+)?(?:deprecationwarning|experimentalwarning|warning)\s*:)/i;
const NODE_WARNING_TRACE_HINT_RE = /^\(Use `node --trace-(?:deprecation|warnings) \.\.\.` to show where the warning was created\)$/i;

/** 判断单行文本是否属于空闲态 ACP CLI 诊断警告行。 */
export function isIdleDiagnosticWarningLine(line: string): boolean {
  return IDLE_DIAGNOSTIC_WARNING_LINE_RE.test(line.trim());
}

/**
 * 判断一段独立入站分片是否整体仅为完整的诊断警告（每条诊断行在前缀后都有具体内容）。
 * - 完整单条告警（如 `Warning: clamping SessionEnd hook timeout to 3s in ...`）返回 `true`，
 *   可在 `AcpIdleAsyncBridge.ingestIdleUpdate()` 直接静默丢弃，避免起定时器或与后续合法通知粘连；
 * - 仅有前缀的分片（如 `Warning:` / `Warning: `）返回 `false`，留待聚拢后由 `stripLeadingIdleDiagnosticLines` 整段剥离。
 */
export function isStandaloneIdleDiagnosticChunk(text: string): boolean {
  const nonEmptyLines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!nonEmptyLines.length) return false;
  let sawDiagnosticWithBody = false;
  for (const line of nonEmptyLines) {
    const match = IDLE_DIAGNOSTIC_WARNING_LINE_RE.exec(line);
    if (match) {
      if (line.slice(match[0].length).trim().length === 0) return false;
      sawDiagnosticWithBody = true;
      continue;
    }
    if (sawDiagnosticWithBody && NODE_WARNING_TRACE_HINT_RE.test(line)) {
      continue;
    }
    return false;
  }
  return sawDiagnosticWithBody;
}

/**
 * 从文本开头剥离连续的 CLI 诊断警告行（含紧随的 Node trace 提示行与空行），
 * 完整保留其后的合法后台通知正文，且绝不误删多行正文中间出现的 Warning 行。
 */
export function stripLeadingIdleDiagnosticLines(text: string): string {
  if (!text) return '';
  const lines = text.split(/\r?\n/);
  let index = 0;
  let strippedAny = false;
  while (index < lines.length) {
    const trimmed = lines[index]!.trim();
    if (!trimmed) {
      index += 1;
      continue;
    }
    if (IDLE_DIAGNOSTIC_WARNING_LINE_RE.test(trimmed)) {
      strippedAny = true;
      index += 1;
      continue;
    }
    if (strippedAny && NODE_WARNING_TRACE_HINT_RE.test(trimmed)) {
      index += 1;
      continue;
    }
    break;
  }
  if (!strippedAny) return text;
  return lines.slice(index).join('\n');
}

/**
 * 防御性脱敏：在异步后台通知写入时间线、推送 SSE 或送达外部通道前，
 * 屏蔽可能泄露的 Bearer Token、API Key、Webhook/飞书凭据与内部工具令牌，
 * 并将误混入的裸 JSON-RPC 信封收敛掉，避免把底层协议噪声或机密甩给用户。
 */
export function redactAsyncNoticeText(text: string): string {
  if (!text) return text;
  let result = text
    .replace(/(Authorization\s*:\s*Bearer\s+)(?!\[REDACTED\])([^\s'",}\])）;；。]+)/gi, '$1[REDACTED]')
    .replace(/(\bBearer\s+)(?!\[REDACTED\])([A-Za-z0-9._~+/=-]{12,})/g, '$1[REDACTED]')
    .replace(/(agentdock_group_tools_token\s*[=:]\s*['"]?)(?!\[REDACTED\])([^\s'",}\])）;；。]+)/gi, '$1[REDACTED]')
    .replace(/(\b(?:app_secret|api_key|apikey|access_token|refresh_token|client_secret|auth_token|private_key|password|secret_key|token)\s*[=:]\s*['"]?)(?!\[REDACTED\])([^\s'",}\])）;；。]{6,})/gi, '$1[REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|cli_[A-Za-z0-9]{12,}|t-[A-Za-z0-9._-]{16,}|v1\.[A-Za-z0-9_-]{32,}|AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED]');

  const trimmed = result.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}') && /"jsonrpc"\s*:\s*"2\.0"/.test(trimmed)) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, any>;
      const extracted = typeof parsed?.error?.message === 'string' && parsed.error.message.trim()
        ? parsed.error.message.trim()
        : typeof parsed?.params?.update?.content?.text === 'string' && parsed.params.update.content.text.trim()
          ? parsed.params.update.content.text.trim()
          : typeof parsed?.params?.message === 'string' && parsed.params.message.trim()
            ? parsed.params.message.trim()
            : '';
      if (extracted) {
        result = redactAsyncNoticeText(extracted);
      }
    } catch {
      // 不是合法 JSON，保留已脱敏文本
    }
  }
  return result;
}
