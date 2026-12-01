import type { Locale } from '@agent-dock/agent-dock-shared';
import type { Session, Task } from './api';
import { bi } from './i18n';
import { busyStates } from './session-states';

export type TraceExportScope = 'session' | 'task';
export type TraceExportFormat = 'md' | 'json';
export type TraceExportLang = 'zh' | 'en';

export const TRACE_REDACTION_RULE_IDS = ['tokens', 'headers', 'urls', 'fields'] as const;
export type TraceRedactionRuleId = (typeof TRACE_REDACTION_RULE_IDS)[number];

export interface TraceRedactionRuleSpec {
  id: TraceRedactionRuleId;
  title: string;
  description: string;
  before: string;
  after: string;
}

export const ACTIVE_TASK_STATUSES = new Set(['queued', 'running']);

export function localeToTraceLang(locale: Locale): TraceExportLang {
  return locale === 'en-US' ? 'en' : 'zh';
}

export function getTraceRedactionRuleSpecs(locale: Locale): TraceRedactionRuleSpec[] {
  return [
    {
      id: 'tokens',
      title: bi('访问令牌与 API Key', 'Access Tokens & API Keys', locale),
      description: bi(
        '替换 Bearer / Basic、v1.*、sk-*、ghp_*、飞书 t-/u-/cli_secret 与 JWT',
        'Replaces Bearer / Basic, v1.*, sk-*, ghp_*, Lark t-/u-/cli_secret & JWTs',
        locale
      ),
      before: 'Bearer sk-proj-9xK2…',
      after: 'Bearer [REDACTED]'
    },
    {
      id: 'headers',
      title: bi('请求头与 Cookie', 'Auth Headers & Cookies', locale),
      description: bi(
        '替换 Authorization、Cookie、Set-Cookie、X-API-Key 与 curl -b/-u 凭据',
        'Replaces Authorization, Cookie, Set-Cookie, X-API-Key & curl -b/-u credentials',
        locale
      ),
      before: 'Cookie: agentdock_web=abc…',
      after: 'Cookie: [REDACTED]'
    },
    {
      id: 'urls',
      title: bi('带凭证 URL 与私钥', 'Credentialed URLs & Private Keys', locale),
      description: bi(
        '替换 ?t= / ?token= / ?access_token=、user:pass@host 与 PEM 私钥块',
        'Replaces ?t= / ?token= / ?access_token=, user:pass@host & PEM private keys',
        locale
      ),
      before: 'https://u:pw@host?t=xyz',
      after: 'https://[REDACTED]@host?t=[REDACTED]'
    },
    {
      id: 'fields',
      title: bi('敏感字段与配置密钥', 'Sensitive Fields & Configured Secrets', locale),
      description: bi(
        '递归替换提示词、工具入参/输出、报错中的 *secret*/*password*/*token* 与本机密钥',
        'Recursively masks *secret*/*password*/*token* across prompts, tool I/O, errors & local keys',
        locale
      ),
      before: 'LARK_APP_SECRET=sec_98a7…',
      after: 'LARK_APP_SECRET=[REDACTED]'
    }
  ];
}

export function normalizeSelectedRedactionRules(
  rules: readonly TraceRedactionRuleId[]
): TraceRedactionRuleId[] {
  const set = new Set(rules);
  return TRACE_REDACTION_RULE_IDS.filter(id => set.has(id));
}

export function toggleTraceRedactionRule(
  selected: readonly TraceRedactionRuleId[],
  ruleId: TraceRedactionRuleId
): TraceRedactionRuleId[] {
  const set = new Set(selected);
  if (set.has(ruleId)) set.delete(ruleId);
  else set.add(ruleId);
  return TRACE_REDACTION_RULE_IDS.filter(id => set.has(id));
}

export function buildTraceExportUrl(input: {
  sessionId: string;
  scope?: TraceExportScope;
  taskId?: string;
  format: TraceExportFormat;
  lang: TraceExportLang;
  redact?: boolean;
  redactRules?: readonly TraceRedactionRuleId[];
}): string {
  const scope = input.scope ?? 'session';
  const params = new URLSearchParams({
    scope,
    format: input.format,
    lang: input.lang
  });
  if (scope === 'task' && input.taskId) {
    params.set('taskId', input.taskId);
  }
  if (input.redact === false) {
    params.set('redact', 'false');
  } else if (input.redactRules !== undefined) {
    const normalized = normalizeSelectedRedactionRules(input.redactRules);
    if (normalized.length === 0) {
      params.set('redact', 'false');
    } else if (normalized.length < TRACE_REDACTION_RULE_IDS.length) {
      params.set('redactRules', normalized.join(','));
    }
  }
  return `/api/sessions/${encodeURIComponent(input.sessionId)}/trace/export?${params.toString()}`;
}

export function parseContentDispositionFilename(header: string | null | undefined, fallback: string): string {
  if (!header) return fallback;
  const starMatch = header.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (starMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(starMatch[1].trim());
      if (decoded) return decoded;
    } catch { /* fall through */ }
  }
  const quotedMatch = header.match(/filename\s*=\s*"([^"]+)"/i);
  if (quotedMatch?.[1]?.trim()) return quotedMatch[1].trim();
  const bareMatch = header.match(/filename\s*=\s*([^;\s]+)/i);
  if (bareMatch?.[1]?.trim()) return bareMatch[1].trim();
  return fallback;
}

export function isSessionTraceInProgress(
  session: Pick<Session, 'state'>,
  tasks: readonly Pick<Task, 'status'>[] = []
): boolean {
  return busyStates.has(session.state) || tasks.some(item => ACTIVE_TASK_STATUSES.has(item.status));
}

export function fallbackTraceFilename(input: {
  sessionId: string;
  format: TraceExportFormat;
  redacted?: boolean;
}): string {
  const ext = input.format === 'json' ? 'json' : 'md';
  const safeSession = input.sessionId.replace(/[^a-zA-Z0-9._-]+/g, '_');
  const rawSuffix = input.redacted === false ? '-raw' : '';
  return `agent-dock-trace-${safeSession}${rawSuffix}.${ext}`;
}
