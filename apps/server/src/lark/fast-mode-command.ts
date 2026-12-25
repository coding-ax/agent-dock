import type { Session, SessionFastModeStatus } from '@agent-dock/agent-dock-shared';

export type FastModeCommand =
  | { kind: 'toggle' }
  | { kind: 'set'; enabled: boolean; followUpPrompt?: string }
  | { kind: 'status' }
  | { kind: 'help'; invalidArg?: string };

export interface FastModeCapableRuntime {
  setFastMode?(id: string, enabled: boolean): Promise<Pick<Session, 'id'> & Partial<Pick<Session, 'agentId' | 'model' | 'fastMode'>>>;
  getFastModeStatus?(id: string, options?: { probe?: boolean }): Promise<SessionFastModeStatus>;
}

export interface FastModeCommandResult {
  handled: true;
  ok: boolean;
  /** 若用户发送了 `/fast on <后续任务>` 且切换成功，则附带剥离命令后的正文继续派发。 */
  followUpPrompt?: string;
  title: string;
  markdown: string;
  plainText: string;
  enabled?: boolean;
}

const ON_TOKENS = new Set(['on', 'fast', 'enable', 'enabled', 'true', '1', '开', '开启']);
const OFF_TOKENS = new Set(['off', 'standard', 'normal', 'disable', 'disabled', 'false', '0', '关', '关闭']);
const STATUS_TOKENS = new Set(['status', 'check', 'info', '?', '状态']);

/**
 * 解析飞书机器人与 `/ai` 个人助手入口的 `/fast` 控制命令。
 * 必须在 AgentDock 拼接预注入 Prompt、`[用户请求]` 等上下文包装之前调用，
 * 确保上下文位置绝不影响 `/fast` 识别，也绝不把误拼命令当普通文本错发给模型。
 */
export function parseFastModeCommand(rawText: string): FastModeCommand | undefined {
  const trimmed = rawText.trim();
  const match = trimmed.match(/^\/fast(?:\s+([\s\S]*))?$/i);
  if (!match) return undefined;
  const rest = (match[1] ?? '').trim();
  if (!rest) return { kind: 'toggle' };
  const tokenMatch = rest.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  const token = (tokenMatch?.[1] ?? '').trim().toLowerCase();
  const remainder = (tokenMatch?.[2] ?? '').trim();
  if (ON_TOKENS.has(token)) {
    return { kind: 'set', enabled: true, ...(remainder ? { followUpPrompt: remainder } : {}) };
  }
  if (OFF_TOKENS.has(token)) {
    return { kind: 'set', enabled: false, ...(remainder ? { followUpPrompt: remainder } : {}) };
  }
  if (STATUS_TOKENS.has(token) && !remainder) {
    return { kind: 'status' };
  }
  return { kind: 'help', invalidArg: tokenMatch?.[1] ?? rest };
}

function usageLine(entryPrefix: string): string {
  const p = entryPrefix ? `${entryPrefix} ` : '';
  return `\`${p}/fast\`（切换）、\`${p}/fast on\`（开启）、\`${p}/fast off\`（关闭）、\`${p}/fast status\`（查看状态）`;
}

function sessionMetaLine(agentId: string, model?: string): string {
  return `当前会话：Agent \`${agentId}\`${model ? ` · 模型 \`${model}\`` : ''}`;
}

export async function executeFastModeCommand(
  runtime: FastModeCapableRuntime,
  session: Pick<Session, 'id' | 'agentId' | 'model' | 'fastMode'>,
  command: FastModeCommand,
  options: { entryPrefix?: string } = {}
): Promise<FastModeCommandResult> {
  const prefix = options.entryPrefix ?? '';
  const usage = usageLine(prefix);

  if (command.kind === 'help') {
    const markdown = [
      `**未识别的 \`/fast\` 参数**：\`${command.invalidArg ?? ''}\``,
      '',
      '为避免误把命令当作普通对话发送，本次未向模型派发。',
      `可用用法：${usage}`,
      `如需开启后立即执行任务，可发送 \`${prefix ? `${prefix} ` : ''}/fast on <你的任务>\`。`
    ].join('\n');
    return {
      handled: true,
      ok: false,
      title: 'Codex Fast 模式用法说明',
      markdown,
      plainText: markdown.replace(/\*\*/g, '')
    };
  }

  if (!runtime.setFastMode || !runtime.getFastModeStatus) {
    const reason = '当前运行环境未启用 fast 模式控制接口，请确认 AgentDock 服务端已更新。';
    const markdown = `**暂不支持切换 Codex fast 模式**\n\n${reason}\n\n${sessionMetaLine(session.agentId, session.model)}`;
    return {
      handled: true,
      ok: false,
      title: 'Codex Fast 模式暂不支持',
      markdown,
      plainText: markdown.replace(/\*\*/g, '')
    };
  }

  if (command.kind === 'status') {
    const status = await runtime.getFastModeStatus(session.id, { probe: true });
    if (!status.supported) {
      const reason = status.reason || `当前会话（Agent: ${status.agentId}）不支持 Codex fast 模式。`;
      const markdown = [
        '**当前会话不支持 Codex fast 模式**',
        '',
        `原因：${reason}`,
        sessionMetaLine(status.agentId, status.model)
      ].join('\n');
      return {
        handled: true,
        ok: false,
        title: 'Codex Fast 模式状态（不支持）',
        markdown,
        plainText: markdown.replace(/\*\*/g, ''),
        enabled: false
      };
    }
    const stateLabel = status.enabled ? '已开启（1.5x 加速）' : '已关闭（标准速度）';
    const markdown = [
      `**Codex fast 模式：${stateLabel}**`,
      '',
      `- ${sessionMetaLine(status.agentId, status.model)}`,
      '- 作用域：当前飞书会话（休眠唤醒或重连后自动保持）',
      `- 用法：${usage}`
    ].join('\n');
    return {
      handled: true,
      ok: true,
      title: `Codex Fast 模式：${status.enabled ? '已开启' : '已关闭'}`,
      markdown,
      plainText: markdown.replace(/\*\*/g, ''),
      enabled: status.enabled
    };
  }

  let targetEnabled: boolean;
  if (command.kind === 'toggle') {
    const status = await runtime.getFastModeStatus(session.id, { probe: true });
    if (!status.supported) {
      const reason = status.reason || `当前会话（Agent: ${status.agentId}）不支持 Codex fast 模式。`;
      const markdown = [
        '**无法切换 Codex fast 模式**',
        '',
        `原因：${reason}`,
        sessionMetaLine(status.agentId, status.model)
      ].join('\n');
      return {
        handled: true,
        ok: false,
        title: 'Codex Fast 模式不可用',
        markdown,
        plainText: markdown.replace(/\*\*/g, ''),
        enabled: false
      };
    }
    targetEnabled = !status.enabled;
  } else {
    targetEnabled = command.enabled;
  }

  try {
    const updated = await runtime.setFastMode(session.id, targetEnabled);
    const stateLabel = targetEnabled ? '已开启（1.5x 加速，用量消耗会相应提高）' : '已关闭（恢复标准速度）';
    const followUpPrompt = command.kind === 'set' ? command.followUpPrompt : undefined;
    const markdown = [
      `**Codex fast 模式${stateLabel}**`,
      '',
      `- ${sessionMetaLine(updated.agentId ?? session.agentId, updated.model ?? session.model)}`,
      '- 生效范围：当前飞书会话的本轮及后续对话（休眠唤醒与重连后自动保持）',
      `- 随时调整：${usage}`
    ].join('\n');
    return {
      handled: true,
      ok: true,
      ...(followUpPrompt ? { followUpPrompt } : {}),
      title: targetEnabled ? 'Codex Fast 模式已开启' : 'Codex Fast 模式已关闭',
      markdown,
      plainText: markdown.replace(/\*\*/g, ''),
      enabled: targetEnabled
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const markdown = [
      `**无法${targetEnabled ? '开启' : '关闭'} Codex fast 模式**`,
      '',
      `原因：${reason}`,
      sessionMetaLine(session.agentId, session.model)
    ].join('\n');
    return {
      handled: true,
      ok: false,
      title: 'Codex Fast 模式切换失败',
      markdown,
      plainText: markdown.replace(/\*\*/g, '')
    };
  }
}
