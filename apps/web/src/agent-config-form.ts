import type { Agent } from './api';
import { bi } from './i18n';

/**
 * Agent 表单的草稿与校验。
 *
 * 保留最常用的字段：名称、启动命令、启动参数（可选）、工作目录（可选）。
 *
 * 其余字段（协议、超时、补充模型、模型、reasoning effort、pause/resume、权限模式、
 * 环境变量、系统提示词）仍由扫描/探测或 schema 默认值承担，不增加冗余配置项。
 *
 * id 不再由用户填写：从名称派生。内置 Agent 的 id 是机器给的且不可改（AGENT_ID_IMMUTABLE），
 * 自定义 Agent 让人手填 id 只是多一个要解释的规则。
 */
export interface AgentFormDraft {
  name: string;
  command: string;
  args?: string;
  cwd: string;
}

export interface FormError { field: keyof AgentFormDraft; message: string }

export interface KnownCliLaunchHint {
  cli: string;
  builtinId: string;
  builtinName: string;
  /** 建议补全到「启动参数」的文本；若该内置 CLI 依赖专用桥接脚本（如 claude/codex），则为 undefined。 */
  suggestedArgs?: string;
  /** 用户把带参数的完整命令（如 `agy acp`）整段粘贴进「启动命令」时给出拆分建议。 */
  suggestedCommand?: string;
  message: string;
}

const idPattern = /^[a-z0-9][a-z0-9-_]*$/;

/** 将单行参数字符串按空白与基础引号拆分为 argv 数组。 */
export function parseAgentArgs(raw?: string): string[] {
  const input = (raw ?? '').trim();
  if (!input) return [];
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (escaping) current += '\\';
  if (current.length > 0) tokens.push(current);
  return tokens;
}

/** 将 argv 数组序列化回单行输入框文本。 */
export function formatAgentArgs(args?: string[]): string {
  if (!args?.length) return '';
  return args.map(arg => (/[\s"'\\]/.test(arg) ? `"${arg.replace(/(["\\])/g, '\\$1')}"` : arg)).join(' ');
}

function commandBasename(rawCommand: string): string {
  const trimmed = rawCommand.trim();
  if (!trimmed) return '';
  const parts = trimmed.split(/[\\/]/);
  return (parts[parts.length - 1] ?? '').replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
}

interface KnownCliRule {
  builtinId: string;
  builtinName: string;
  requiredFlag?: string;
  acceptedFlags?: string[];
  usesBundledBridge?: boolean;
}

const KNOWN_BUILTIN_CLI_RULES: Record<string, KnownCliRule> = {
  agy: { builtinId: 'antigravity', builtinName: 'Google Antigravity', requiredFlag: 'acp', acceptedFlags: ['acp'] },
  antigravity: { builtinId: 'antigravity', builtinName: 'Google Antigravity', requiredFlag: 'acp', acceptedFlags: ['acp'] },
  gemini: { builtinId: 'gemini', builtinName: 'Gemini', requiredFlag: '--acp', acceptedFlags: ['--acp', '--experimental-acp'] },
  copilot: { builtinId: 'copilot', builtinName: 'GitHub Copilot', requiredFlag: '--acp', acceptedFlags: ['--acp'] },
  qodercli: { builtinId: 'qoder', builtinName: 'Qoder', requiredFlag: '--acp', acceptedFlags: ['--acp'] },
  'cursor-agent': { builtinId: 'cursor', builtinName: 'Cursor Agent', requiredFlag: 'acp', acceptedFlags: ['acp'] },
  opencode: { builtinId: 'opencode', builtinName: 'OpenCode', requiredFlag: 'acp', acceptedFlags: ['acp'] },
  kimi: { builtinId: 'kimi', builtinName: 'Kimi', requiredFlag: 'acp', acceptedFlags: ['acp'] },
  qwen: { builtinId: 'qwen', builtinName: 'Qwen Code', requiredFlag: '--acp', acceptedFlags: ['--acp', '--experimental-acp'] },
  claude: { builtinId: 'claude', builtinName: 'Claude Code', usesBundledBridge: true },
  codex: { builtinId: 'codex', builtinName: 'Codex', usesBundledBridge: true }
};

/**
 * 识别用户在自定义 Agent 表单中输入的已知内置 CLI（如裸 `agy` 漏填 `acp`），
 * 优先引导点击「重新扫描本机 CLI」或一键补全必需的 ACP 参数，避免保存成无法握手的残缺配置。
 */
export function detectKnownCliLaunchHint(command: string, argsRaw = ''): KnownCliLaunchHint | undefined {
  const trimmedCommand = command.trim();
  if (!trimmedCommand) return undefined;

  const commandTokens = parseAgentArgs(trimmedCommand);
  const firstToken = commandTokens[0] ?? trimmedCommand;
  const embeddedArgs = commandTokens.length > 1 ? commandTokens.slice(1) : [];
  const base = commandBasename(firstToken);
  const rule = KNOWN_BUILTIN_CLI_RULES[base];
  if (!rule) return undefined;

  if (embeddedArgs.length > 0 && rule.requiredFlag) {
    const mergedArgs = [...embeddedArgs, ...parseAgentArgs(argsRaw)];
    const hasFlag = (rule.acceptedFlags ?? [rule.requiredFlag]).some(flag => mergedArgs.includes(flag));
    const suggestedArgs = formatAgentArgs(hasFlag ? mergedArgs : [rule.requiredFlag, ...mergedArgs]);
    return {
      cli: base,
      builtinId: rule.builtinId,
      builtinName: rule.builtinName,
      suggestedCommand: firstToken,
      suggestedArgs,
      message: bi(
        `「${rule.builtinName}」属于内置 Agent，建议先点击「重新扫描本机 CLI」自动发现；若需手动配置，请将命令与参数拆开（命令填 ${firstToken}，参数填 ${suggestedArgs}）。`,
        `"${rule.builtinName}" is a built-in Agent — click "Rescan local CLIs" first. To configure manually, split command (${firstToken}) and args (${suggestedArgs}).`
      )
    };
  }

  if (rule.usesBundledBridge) {
    return {
      cli: base,
      builtinId: rule.builtinId,
      builtinName: rule.builtinName,
      message: bi(
        `「${rule.builtinName}」（${base}）需要通过内置 ACP 桥接启动，直接填写裸命令无法完成 ACP 握手。请点击「重新扫描本机 CLI」自动添加为内置 Agent。`,
        `"${rule.builtinName}" (${base}) requires its bundled ACP bridge and cannot speak ACP directly as a bare command. Click "Rescan local CLIs" to add it as a built-in Agent.`
      )
    };
  }

  const parsedArgs = parseAgentArgs(argsRaw);
  const accepted = rule.acceptedFlags ?? (rule.requiredFlag ? [rule.requiredFlag] : []);
  if (rule.requiredFlag && !accepted.some(flag => parsedArgs.includes(flag))) {
    const nextArgs = formatAgentArgs([rule.requiredFlag, ...parsedArgs]);
    return {
      cli: base,
      builtinId: rule.builtinId,
      builtinName: rule.builtinName,
      suggestedArgs: nextArgs,
      message: bi(
        `检测到内置支持的 ${rule.builtinName} CLI（${base}），ACP 模式需要参数「${rule.requiredFlag}」。建议先点击「重新扫描本机 CLI」自动发现，或一键补全启动参数。`,
        `Detected built-in ${rule.builtinName} CLI (${base}), which requires "${rule.requiredFlag}" for ACP mode. Click "Rescan local CLIs" first, or apply the launch args below.`
      )
    };
  }

  return undefined;
}

export function agentToDraft(agent?: Agent): AgentFormDraft {
  return {
    name: agent?.name ?? '',
    command: agent?.command ?? '',
    args: formatAgentArgs(agent?.args),
    cwd: agent?.cwd ?? ''
  };
}

export function newAgentDraft(): AgentFormDraft {
  return agentToDraft(undefined);
}

/**
 * 从名称派生 id：转小写、非字母数字压成连字符、去掉首尾连字符。
 *
 * 派生结果必须过 idPattern——非 ASCII 名称（比如纯中文）会被压成空串，
 * 那种情况由调用方补一个兜底值，这里只负责保证「有字符时」的形态。
 */
export function nameToId(name: string): string {
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return idPattern.test(slug) ? slug : '';
}

/**
 * 挑一个不与现有 id 冲突的 id：重名时依次加 -2、-3……
 *
 * 不做静默覆盖：同名的两个自定义 Agent 若能共用 id，保存第二个会顶掉第一个的配置。
 */
export function uniqueAgentId(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base = nameToId(name) || 'agent';
  if (!used.has(base)) return base;
  for (let suffix = 2; ; suffix++) {
    const candidate = `${base}-${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
}

export function validateDraft(draft: AgentFormDraft): FormError[] {
  const errors: FormError[] = [];
  if (!draft.name.trim()) errors.push({ field: 'name', message: bi("名称不能为空", "Name is required") });
  if (!draft.command.trim()) errors.push({ field: 'command', message: bi("启动命令不能为空", "Launch command is required") });
  return errors;
}

export function canSave(draft: AgentFormDraft): boolean {
  return validateDraft(draft).length === 0;
}

/**
 * 表单 → API 提交体。
 *
 * 只下发这三个字段。被移除的字段不再出现在提交体里，于是服务端 schema 的默认值生效——
 * 编辑一个存量 Agent 时，它原有的 args/env/systemPrompt 等值会保持原样吗？不会：
 * updateAgent 是按提交体合并的，未提交的字段走 schema 默认值。这正是我们要的语义
 * （这些字段已无法从 UI 编辑，任由它们保留旧值只会让库里出现表里不一的行），
 * 但内置 Agent 不受影响——它们每次启动都由 scanBuiltinAgents 重写。
 */
export function draftToPayload(draft: AgentFormDraft) {
  const args = parseAgentArgs(draft.args);
  return {
    name: draft.name.trim(),
    command: draft.command.trim(),
    // 启动参数留空时不下发，让服务端 schema 默认值生效；填写时按 argv 数组传给服务端。
    ...(args.length ? { args } : {}),
    // 空字符串表示「跟随会话 cwd」，不下发这个键，避免把空串写成一个真实的空路径。
    ...(draft.cwd.trim() ? { cwd: draft.cwd.trim() } : {})
  };
}
