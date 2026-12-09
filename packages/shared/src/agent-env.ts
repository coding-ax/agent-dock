import { z } from 'zod';

/** POSIX 风格环境变量名：仅允许字母、数字与下划线，且不能以数字开头。 */
export const AGENT_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 包含敏感字样的环境变量名（前端默认脱敏展示，支持显隐切换）。 */
export const SENSITIVE_AGENT_ENV_KEY_PATTERN = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i;

export function isValidAgentEnvKey(key: string): boolean {
  return AGENT_ENV_KEY_PATTERN.test(key);
}

export function isSensitiveAgentEnvKey(key: string): boolean {
  return SENSITIVE_AGENT_ENV_KEY_PATTERN.test(key);
}

/**
 * 环境变量字典 Schema：
 * - 自动 trim 变量名首尾空白；
 * - 校验合法的 POSIX 变量名与 trim 后的重复键；
 * - 拒绝含 NUL 字节（\0）的值；允许空字符串（可用于覆盖并清空继承自父进程的同名变量）。
 */
export const agentEnvRecordSchema = z.record(z.string(), z.string()).superRefine((record, ctx) => {
  const seen = new Set<string>();
  for (const [rawKey, value] of Object.entries(record)) {
    const key = rawKey.trim();
    if (!key || !isValidAgentEnvKey(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [rawKey],
        message: `环境变量名不合法（仅允许字母、数字与下划线，且不能以数字开头）：${rawKey || '(空)'}`
      });
      continue;
    }
    if (seen.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [rawKey],
        message: `存在重复的环境变量名：${key}`
      });
      continue;
    }
    seen.add(key);
    if (value.includes('\0')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [rawKey],
        message: `环境变量「${key}」的值不能包含空字符`
      });
    }
  }
}).transform(record => {
  const normalized: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(record)) {
    normalized[rawKey.trim()] = value;
  }
  return normalized;
});

/** 合并内置默认层与用户自定义层（同名 key 以用户层覆盖默认层）。 */
export function mergeAgentEnv(
  defaultEnv?: Record<string, string>,
  userEnv?: Record<string, string>
): Record<string, string> {
  return { ...(defaultEnv ?? {}), ...(userEnv ?? {}) };
}

/**
 * 兼容旧版未拆分 defaultEnv/userEnv 的持久化行：
 * 从有效 env 中剔除与内置默认完全相同的键值，余下的即为历史用户配置。
 */
export function diffUserEnvFromEffective(
  effectiveEnv?: Record<string, string>,
  defaultEnv?: Record<string, string>
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(effectiveEnv ?? {})) {
    if (!defaultEnv || !(key in defaultEnv) || defaultEnv[key] !== value) {
      result[key] = value;
    }
  }
  return result;
}

export interface AgentEnvLayers {
  defaultEnv: Record<string, string>;
  userEnv: Record<string, string>;
  effectiveEnv: Record<string, string>;
}

/** 统一解析 Agent 的三层环境变量视图（内置默认 / 用户覆写 / 最终生效）。 */
export function resolveAgentEnvLayers(agent: {
  builtin?: boolean;
  env?: Record<string, string>;
  defaultEnv?: Record<string, string>;
  userEnv?: Record<string, string>;
}): AgentEnvLayers {
  const defaultEnv = agent.builtin ? { ...(agent.defaultEnv ?? {}) } : {};
  const userEnv = agent.userEnv !== undefined
    ? { ...agent.userEnv }
    : diffUserEnvFromEffective(agent.env, defaultEnv);
  return {
    defaultEnv,
    userEnv,
    effectiveEnv: mergeAgentEnv(defaultEnv, userEnv)
  };
}

export function areEnvRecordsEqual(a?: Record<string, string>, b?: Record<string, string>): boolean {
  const aEntries = Object.entries(a ?? {}).sort(([k1], [k2]) => k1.localeCompare(k2));
  const bEntries = Object.entries(b ?? {}).sort(([k1], [k2]) => k1.localeCompare(k2));
  if (aEntries.length !== bEntries.length) return false;
  return aEntries.every(([k, v], idx) => bEntries[idx]![0] === k && bEntries[idx]![1] === v);
}
