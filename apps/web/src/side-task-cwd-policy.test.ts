import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { renderCwdPolicyPrompt, type AssistantCwdPolicy } from '@agent-dock/agent-dock-shared';
import { I18nProvider } from './i18n';
import {
  cloneCwdPolicy,
  createBlankWorkspaceHint,
  createWorkspaceHintFromProject,
  DEFAULT_CWD_POLICY,
  formatAliasesInput,
  parseAliasesInput,
  prepareCwdPolicyPayload,
  reorderWorkspaces,
  validateCwdPolicyDraft
} from './side-task-cwd-policy';
import { SideTaskCwdPolicyPanel } from './SideTaskCwdPolicyPanel';

describe('side-task-cwd-policy helpers & UI panel', () => {
  it('supports adding, importing projects, reordering, parsing aliases, and preparing payloads', () => {
    const first = createBlankWorkspaceHint([], 'en-US');
    expect(first.id).toBe('workspace');

    const imported = createWorkspaceHintFromProject(
      { name: 'agent-dock', cwd: '/Users/dev/workspace/agent-dock' },
      [first],
      'zh-CN'
    );
    expect(imported).toMatchObject({
      id: 'agent-dock',
      name: 'agent-dock',
      path: '/Users/dev/workspace/agent-dock',
      enabled: true
    });

    const reordered = reorderWorkspaces([first, imported], 0, 1);
    expect(reordered.map(item => item.id)).toEqual(['agent-dock', 'workspace']);

    expect(parseAliasesInput('agentdock, 主仓，dock, AgentDock')).toEqual(['agentdock', '主仓', 'dock']);
    expect(formatAliasesInput(['agentdock', 'dock'])).toBe('agentdock, dock');

    const draft: AssistantCwdPolicy = {
      ...cloneCwdPolicy(DEFAULT_CWD_POLICY),
      defaultCwdMode: 'custom',
      defaultSideTaskCwd: '  /Users/dev/neutral  ',
      workspaces: [
        {
          id: ' agent-dock ',
          name: ' AgentDock ',
          path: ' /Users/dev/workspace/agent-dock ',
          when: ' 核心开发 ',
          aliases: ['dock', ''],
          enabled: true
        }
      ],
      extraGuidance: '  通用任务不传 --cwd  '
    };

    const payload = prepareCwdPolicyPayload(draft);
    expect(payload).toEqual({
      version: 1,
      defaultCwdMode: 'custom',
      defaultSideTaskCwd: '/Users/dev/neutral',
      warnOnPathMismatch: true,
      workspaces: [
        {
          id: 'agent-dock',
          name: 'AgentDock',
          path: '/Users/dev/workspace/agent-dock',
          when: '核心开发',
          aliases: ['dock'],
          enabled: true
        }
      ],
      extraGuidance: '通用任务不传 --cwd'
    });

    const preview = renderCwdPolicyPrompt(payload, { effectiveDefaultCwd: '/Users/dev/neutral', homeDirectory: '/Users/dev' });
    expect(preview).toContain('<agentdock-directory-routing>');
    expect(preview).toContain('`agent-dock`');
    expect(preview).toContain('/Users/dev/neutral');
  });

  it('validates custom defaultSideTaskCwd, duplicate workspace IDs, bad slugs, and relative paths', () => {
    const missingCustom = validateCwdPolicyDraft({
      ...DEFAULT_CWD_POLICY,
      defaultCwdMode: 'custom',
      defaultSideTaskCwd: ''
    });
    expect(missingCustom.some(issue => issue.field === 'defaultSideTaskCwd')).toBe(true);

    const relativeCustom = validateCwdPolicyDraft({
      ...DEFAULT_CWD_POLICY,
      defaultCwdMode: 'custom',
      defaultSideTaskCwd: 'relative/folder'
    });
    expect(relativeCustom.some(issue => issue.field === 'defaultSideTaskCwd')).toBe(true);

    const workspaceIssues = validateCwdPolicyDraft({
      ...DEFAULT_CWD_POLICY,
      workspaces: [
        { id: 'Bad ID', name: '', path: 'rel/path', when: '', enabled: true },
        { id: 'repo-a', name: 'Repo A', path: '/Users/dev/repo-a', when: '', enabled: true },
        { id: 'repo-a', name: 'Repo A Dup', path: '/Users/dev/repo-a2', when: '', enabled: true }
      ]
    });
    expect(workspaceIssues.some(i => i.workspaceIndex === 0 && i.field === 'id')).toBe(true);
    expect(workspaceIssues.some(i => i.workspaceIndex === 0 && i.field === 'name')).toBe(true);
    expect(workspaceIssues.some(i => i.workspaceIndex === 0 && i.field === 'path')).toBe(true);
    expect(workspaceIssues.some(i => i.workspaceIndex === 2 && i.field === 'id')).toBe(true);
  });

  it('renders SideTaskCwdPolicyPanel cleanly via SSR in both zh-CN and en-US with default inherit_main and zero CJK leaks in English', () => {
    expect(DEFAULT_CWD_POLICY.defaultCwdMode).toBe('inherit_main');
    const qc = new QueryClient();
    const zhHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(I18nProvider, { locale: 'zh-CN' }, createElement(SideTaskCwdPolicyPanel, { mainCwd: '/Users/dev/repo-a' }))
      )
    );
    expect(zhHtml).toContain('data-testid="side-task-cwd-policy"');
    expect(zhHtml).toContain('侧边任务默认目录与目录路由');
    expect(zhHtml).toContain('data-testid="cwd-policy-status-badge"');
    expect(zhHtml).toContain('继承主会话目录（默认）');

    const enHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(I18nProvider, { locale: 'en-US' }, createElement(SideTaskCwdPolicyPanel, { mainCwd: '/Users/dev/repo-a' }))
      )
    );
    expect(enHtml).toContain('Side-Task Default Directory &amp; Workspace Routing');
    expect(enHtml).toContain('Inherit Main CWD (Default)');
    expect(/[\u4e00-\u9fff]/.test(enHtml)).toBe(false);
  });
});
