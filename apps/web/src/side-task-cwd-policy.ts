import {
  CWD_POLICY_EXTRA_GUIDANCE_MAX_CHARS,
  CWD_POLICY_MAX_ALIASES,
  CWD_POLICY_MAX_WORKSPACES,
  DEFAULT_CWD_POLICY,
  isAbsoluteOrHomePath,
  slugifyWorkspaceId,
  WORKSPACE_ROUTE_ID_PATTERN,
  type AssistantCwdPolicy,
  type WorkspaceRouteHint
} from '@agent-dock/agent-dock-shared';
import type { Project } from './api';

export interface CwdDraftValidationIssue {
  workspaceIndex?: number;
  field: string;
  zh: string;
  en: string;
}

export function cloneCwdPolicy(policy: AssistantCwdPolicy): AssistantCwdPolicy {
  return {
    ...policy,
    workspaces: policy.workspaces.map(ws => ({
      ...ws,
      ...(ws.aliases?.length ? { aliases: [...ws.aliases] } : {})
    }))
  };
}

export function parseAliasesInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，\n]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export function formatAliasesInput(aliases?: readonly string[]): string {
  return aliases?.length ? aliases.join(', ') : '';
}

export function createBlankWorkspaceHint(
  existingWorkspaces: readonly WorkspaceRouteHint[],
  locale: 'zh-CN' | 'en-US' = 'zh-CN'
): WorkspaceRouteHint {
  const existingIds = existingWorkspaces.map(item => item.id);
  const id = slugifyWorkspaceId('workspace', existingIds, 'workspace');
  return {
    id,
    name: locale === 'zh-CN' ? '新工作区' : 'New Workspace',
    path: '',
    when: '',
    enabled: true
  };
}

export function createWorkspaceHintFromProject(
  project: Pick<Project, 'name' | 'cwd'>,
  existingWorkspaces: readonly WorkspaceRouteHint[],
  locale: 'zh-CN' | 'en-US' = 'zh-CN'
): WorkspaceRouteHint {
  const existingIds = existingWorkspaces.map(item => item.id);
  const baseName = project.name.trim() || project.cwd.split(/[\\/]/).filter(Boolean).pop() || 'workspace';
  const id = slugifyWorkspaceId(baseName, existingIds, 'workspace');
  return {
    id,
    name: baseName,
    path: project.cwd,
    when: locale === 'zh-CN'
      ? `涉及 ${baseName} 仓库的代码改动、问题排查与构建验证`
      : `Code edits, debugging, and verification in ${baseName}`,
    enabled: true
  };
}

export function reorderWorkspaces(
  workspaces: readonly WorkspaceRouteHint[],
  fromIndex: number,
  toIndex: number
): WorkspaceRouteHint[] {
  if (
    fromIndex < 0
    || fromIndex >= workspaces.length
    || toIndex < 0
    || toIndex >= workspaces.length
    || fromIndex === toIndex
  ) {
    return [...workspaces];
  }
  const next = [...workspaces];
  const [moved] = next.splice(fromIndex, 1);
  if (moved) next.splice(toIndex, 0, moved);
  return next;
}

export function prepareCwdPolicyPayload(draft: AssistantCwdPolicy): AssistantCwdPolicy {
  const workspaces: WorkspaceRouteHint[] = draft.workspaces.map(ws => {
    const aliases = (ws.aliases ?? []).map(item => item.trim()).filter(Boolean);
    return {
      id: ws.id.trim(),
      name: ws.name.trim(),
      path: ws.path.trim(),
      when: ws.when.trim(),
      ...(aliases.length ? { aliases } : {}),
      enabled: ws.enabled
    };
  });
  const defaultSideTaskCwd = draft.defaultSideTaskCwd?.trim() || undefined;
  const extraGuidance = draft.extraGuidance?.trim() || undefined;
  return {
    version: 1,
    defaultCwdMode: draft.defaultCwdMode,
    ...(defaultSideTaskCwd ? { defaultSideTaskCwd } : {}),
    warnOnPathMismatch: draft.warnOnPathMismatch,
    workspaces,
    ...(extraGuidance ? { extraGuidance } : {}),
    ...(draft.updatedAt ? { updatedAt: draft.updatedAt } : {})
  };
}

export function validateCwdPolicyDraft(draft: AssistantCwdPolicy): CwdDraftValidationIssue[] {
  const issues: CwdDraftValidationIssue[] = [];

  if (draft.defaultCwdMode === 'custom') {
    const trimmed = draft.defaultSideTaskCwd?.trim() ?? '';
    if (!trimmed) {
      issues.push({
        field: 'defaultSideTaskCwd',
        zh: '选择「自定义默认目录」时必须填写绝对路径或 ~/ 路径。',
        en: 'Enter an absolute path or ~/ path when "Custom Default" is selected.'
      });
    } else if (!isAbsoluteOrHomePath(trimmed)) {
      issues.push({
        field: 'defaultSideTaskCwd',
        zh: `默认侧边任务目录 "${trimmed}" 必须是绝对路径或以 ~/ 开头。`,
        en: `Default side-task directory "${trimmed}" must be an absolute path or start with ~/.`
      });
    }
  } else if (draft.defaultSideTaskCwd?.trim() && !isAbsoluteOrHomePath(draft.defaultSideTaskCwd.trim())) {
    issues.push({
      field: 'defaultSideTaskCwd',
      zh: `自定义目录 "${draft.defaultSideTaskCwd.trim()}" 必须是绝对路径或以 ~/ 开头。`,
      en: `Custom directory "${draft.defaultSideTaskCwd.trim()}" must be an absolute path or start with ~/.`
    });
  }

  if (draft.workspaces.length > CWD_POLICY_MAX_WORKSPACES) {
    issues.push({
      field: 'workspaces',
      zh: `最多支持 ${CWD_POLICY_MAX_WORKSPACES} 条工作区目录路由。`,
      en: `At most ${CWD_POLICY_MAX_WORKSPACES} workspace entries are supported.`
    });
  }

  if ((draft.extraGuidance?.trim().length ?? 0) > CWD_POLICY_EXTRA_GUIDANCE_MAX_CHARS) {
    issues.push({
      field: 'extraGuidance',
      zh: `补充目录说明最多 ${CWD_POLICY_EXTRA_GUIDANCE_MAX_CHARS} 个字符。`,
      en: `Extra directory notes must be at most ${CWD_POLICY_EXTRA_GUIDANCE_MAX_CHARS} characters.`
    });
  }

  const seen = new Map<string, number>();
  draft.workspaces.forEach((ws, index) => {
    const id = ws.id.trim();
    if (!id) {
      issues.push({
        workspaceIndex: index,
        field: 'id',
        zh: `第 ${index + 1} 条工作区缺少标识 ID。`,
        en: `Workspace #${index + 1} is missing an ID.`
      });
    } else if (!WORKSPACE_ROUTE_ID_PATTERN.test(id)) {
      issues.push({
        workspaceIndex: index,
        field: 'id',
        zh: `工作区 ID "${id}" 格式不合法（仅允许小写字母、数字、-、_，且以字母或数字开头）。`,
        en: `Workspace ID "${id}" is invalid (lowercase letters, digits, "-" or "_", starting with a letter/digit).`
      });
    } else {
      const lower = id.toLowerCase();
      if (seen.has(lower)) {
        issues.push({
          workspaceIndex: index,
          field: 'id',
          zh: `工作区 ID "${id}" 与第 ${(seen.get(lower) ?? 0) + 1} 条重复。`,
          en: `Workspace ID "${id}" duplicates entry #${(seen.get(lower) ?? 0) + 1}.`
        });
      } else {
        seen.set(lower, index);
      }
    }

    if (!ws.name.trim()) {
      issues.push({
        workspaceIndex: index,
        field: 'name',
        zh: `工作区 "${id || `#${index + 1}`}" 缺少显示名称。`,
        en: `Workspace "${id || `#${index + 1}`}" needs a display name.`
      });
    }

    const path = ws.path.trim();
    if (!path) {
      issues.push({
        workspaceIndex: index,
        field: 'path',
        zh: `工作区 "${id || `#${index + 1}`}" 必须填写绝对目录路径。`,
        en: `Workspace "${id || `#${index + 1}`}" requires an absolute directory path.`
      });
    } else if (!isAbsoluteOrHomePath(path)) {
      issues.push({
        workspaceIndex: index,
        field: 'path',
        zh: `工作区 "${id || `#${index + 1}`}" 的路径 "${path}" 必须是绝对路径或以 ~/ 开头。`,
        en: `Workspace "${id || `#${index + 1}`}" path "${path}" must be absolute or start with ~/.`
      });
    }

    if ((ws.aliases?.length ?? 0) > CWD_POLICY_MAX_ALIASES) {
      issues.push({
        workspaceIndex: index,
        field: 'aliases',
        zh: `工作区 "${id || `#${index + 1}`}" 最多支持 ${CWD_POLICY_MAX_ALIASES} 个别名关键词。`,
        en: `Workspace "${id || `#${index + 1}`}" supports at most ${CWD_POLICY_MAX_ALIASES} aliases.`
      });
    }
  });

  return issues;
}

export { DEFAULT_CWD_POLICY };
