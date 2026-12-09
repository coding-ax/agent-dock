import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { renderRoutingPolicyPrompt, type AssistantRoutingPolicy } from '@agent-dock/agent-dock-shared';
import type { Agent } from './api';
import { I18nProvider } from './i18n';
import {
  applyStarterPreset,
  computeRouteHealthBadges,
  createBlankRoute,
  prepareRoutingPolicyPayload,
  reconcileDefaultRoute,
  reorderRoutes,
  validateRoutingPolicyDraft
} from './side-task-routing-policy';
import { SideTaskRoutingPolicyPanel } from './SideTaskRoutingPolicyPanel';

function makeAgent(id: string, name: string, overrides: Partial<Agent> = {}): Agent {
  return {
    id,
    name,
    command: id,
    args: [],
    protocol: 'acp',
    env: {},
    permissionMode: 'full-trust',
    timeout: 600,
    capabilities: { pause: false, resume: true },
    builtin: true,
    disabled: false,
    ...overrides
  };
}

const sampleAgents: Agent[] = [
  makeAgent('claude', 'Claude Code', { extraModels: ['claude-custom-proxy'] }),
  makeAgent('codex', 'Codex'),
  makeAgent('gemini', 'Gemini', { disabled: true })
];

describe('side-task-routing-policy helpers & UI state', () => {
  it('applies all 3 starter presets with valid agent selection and live prompt preview parity', () => {
    const single = applyStarterPreset('single_default', sampleAgents, 'codex', 'en-US');
    expect(single.enabled).toBe(true);
    expect(single.preset).toBe('single_default');
    expect(single.defaultRouteId).toBe('default');
    expect(single.routes).toHaveLength(1);
    expect(single.routes[0]?.agentId).toBe('codex');

    const split = applyStarterPreset('plan_execute', sampleAgents, 'claude', 'zh-CN');
    expect(split.routes.map(r => r.id)).toEqual(['planning', 'execution']);
    expect(split.defaultRouteId).toBe('execution');

    const custom = applyStarterPreset('custom', sampleAgents, 'gemini', 'en-US');
    // gemini is disabled, so defaultPolicyAgentId picks the first enabled agent ('claude')
    expect(custom.routes.every(r => r.agentId === 'claude')).toBe(true);
    expect(custom.routes.map(r => r.id)).toEqual(['planning', 'execution', 'review', 'research']);

    const preview = renderRoutingPolicyPrompt(prepareRoutingPolicyPayload(split));
    expect(preview).toContain('<agentdock-routing-policy>');
    expect(preview).toContain('`planning`');
    expect(preview).toContain('`execution`');
  });

  it('supports adding, reordering, validating, and reconciling default routes', () => {
    const base = applyStarterPreset('plan_execute', sampleAgents, 'claude', 'en-US');
    const added = createBlankRoute(base.routes, 'codex', 'en-US');
    expect(added.id).toBe('route');

    const reordered = reorderRoutes([...base.routes, added], 0, 2);
    expect(reordered.map(r => r.id)).toEqual(['execution', 'route', 'planning']);

    // Disabling the current default route automatically reconciles defaultRouteId to the next enabled route
    const disabledDefault: AssistantRoutingPolicy = reconcileDefaultRoute({
      ...base,
      routes: base.routes.map(r => (r.id === 'execution' ? { ...r, enabled: false } : r))
    });
    expect(disabledDefault.defaultRouteId).toBe('planning');

    // Validation catches duplicate IDs, bad slugs, and disabled agents on enabled rules
    const issues = validateRoutingPolicyDraft({
      ...base,
      routes: [
        { id: 'Bad Slug', name: '', when: '', agentId: 'gemini', enabled: true },
        { id: 'planning', name: 'P1', when: '', agentId: 'claude', enabled: true },
        { id: 'planning', name: 'P2', when: '', agentId: 'claude', enabled: true }
      ]
    }, sampleAgents);
    expect(issues.some(i => i.field === 'id' && i.routeIndex === 0)).toBe(true);
    expect(issues.some(i => i.field === 'name' && i.routeIndex === 0)).toBe(true);
    expect(issues.some(i => i.field === 'agentId' && i.routeIndex === 0)).toBe(true);
    expect(issues.some(i => i.field === 'id' && i.routeIndex === 2)).toBe(true);
  });

  it('computes inline health badges for disabled agents and undiscovered models', () => {
    const disabledAgentBadges = computeRouteHealthBadges(
      { id: 'r1', name: 'G', when: '', agentId: 'gemini', enabled: true },
      sampleAgents
    );
    expect(disabledAgentBadges).toHaveLength(1);
    expect(disabledAgentBadges[0]?.tone).toBe('error');

    const staleModelBadges = computeRouteHealthBadges(
      { id: 'r2', name: 'C', when: '', agentId: 'claude', model: 'claude-old-removed', enabled: true },
      sampleAgents,
      {
        models: [{ id: 'claude-opus-4', name: 'Opus 4' }],
        defaultModel: 'claude-opus-4',
        reasoningEfforts: [{ id: 'medium', name: 'Medium' }],
        source: 'acp'
      }
    );
    expect(staleModelBadges).toHaveLength(1);
    expect(staleModelBadges[0]?.tone).toBe('warning');

    // Extra model configured on agent is recognized without warning
    const extraModelBadges = computeRouteHealthBadges(
      { id: 'r3', name: 'C', when: '', agentId: 'claude', model: 'claude-custom-proxy', enabled: true },
      sampleAgents,
      {
        models: [{ id: 'claude-opus-4', name: 'Opus 4' }],
        defaultModel: 'claude-opus-4',
        reasoningEfforts: [],
        source: 'acp'
      }
    );
    expect(extraModelBadges).toEqual([]);
  });

  it('renders SideTaskRoutingPolicyPanel cleanly via SSR in both zh-CN and en-US with zero CJK leaks in English', () => {
    const qc = new QueryClient();
    const zhHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(I18nProvider, { locale: 'zh-CN' }, createElement(SideTaskRoutingPolicyPanel))
      )
    );
    expect(zhHtml).toContain('data-testid="side-task-routing-policy"');
    expect(zhHtml).toContain('侧边任务模型路由策略');
    expect(zhHtml).toContain('data-testid="routing-master-toggle"');

    const enHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(I18nProvider, { locale: 'en-US' }, createElement(SideTaskRoutingPolicyPanel))
      )
    );
    expect(enHtml).toContain('Side-Task Model Routing');
    expect(/[\u4e00-\u9fff]/.test(enHtml)).toBe(false);
  });
});
