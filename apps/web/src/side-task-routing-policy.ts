import {
  buildRoutingPolicyPreset,
  DEFAULT_ROUTING_POLICY,
  getEnabledRoutes,
  ROUTE_ID_PATTERN,
  ROUTING_POLICY_EXTRA_GUIDANCE_MAX_CHARS,
  ROUTING_POLICY_MAX_ROUTES,
  slugifyRouteId,
  type AssistantRoutingPolicy,
  type ModelRouteRule,
  type RoutingPolicyPreset
} from '@agent-dock/agent-dock-shared';
import type { Agent, AgentModelsResult } from './api';

export interface DraftValidationIssue {
  routeIndex?: number;
  field: string;
  zh: string;
  en: string;
}

export function cloneRoutingPolicy(policy: AssistantRoutingPolicy): AssistantRoutingPolicy {
  return {
    ...policy,
    routes: policy.routes.map(route => ({ ...route }))
  };
}

export function defaultPolicyAgentId(agents: readonly Agent[], mainAgentId?: string): string {
  const enabledAgents = agents.filter(agent => !agent.disabled);
  if (mainAgentId && enabledAgents.some(agent => agent.id === mainAgentId)) {
    return mainAgentId;
  }
  return enabledAgents[0]?.id ?? agents[0]?.id ?? 'claude';
}

export function applyStarterPreset(
  preset: RoutingPolicyPreset,
  agents: readonly Agent[],
  mainAgentId?: string,
  locale: 'zh-CN' | 'en-US' = 'zh-CN'
): AssistantRoutingPolicy {
  return buildRoutingPolicyPreset(preset, defaultPolicyAgentId(agents, mainAgentId), locale);
}

export function createBlankRoute(
  existingRoutes: readonly ModelRouteRule[],
  defaultAgentId: string,
  locale: 'zh-CN' | 'en-US' = 'zh-CN'
): ModelRouteRule {
  const existingIds = existingRoutes.map(route => route.id);
  const id = slugifyRouteId('route', existingIds, 'route');
  return {
    id,
    name: locale === 'zh-CN' ? '新路由规则' : 'New Route',
    when: '',
    agentId: defaultAgentId || 'claude',
    enabled: true
  };
}

export function reorderRoutes(routes: readonly ModelRouteRule[], fromIndex: number, toIndex: number): ModelRouteRule[] {
  if (fromIndex < 0 || fromIndex >= routes.length || toIndex < 0 || toIndex >= routes.length || fromIndex === toIndex) {
    return [...routes];
  }
  const next = [...routes];
  const [moved] = next.splice(fromIndex, 1);
  if (moved) next.splice(toIndex, 0, moved);
  return next;
}

/**
 * Reconcile `defaultRouteId` after a route is toggled, renamed, or removed so the user
 * does not get stuck with a broken default reference.
 */
export function reconcileDefaultRoute(policy: AssistantRoutingPolicy): AssistantRoutingPolicy {
  const enabled = getEnabledRoutes(policy);
  if (policy.fallbackMode !== 'default_route') {
    const valid = policy.defaultRouteId && policy.routes.some(route => route.id === policy.defaultRouteId)
      ? policy.defaultRouteId
      : undefined;
    return { ...policy, ...(valid ? { defaultRouteId: valid } : { defaultRouteId: undefined }) };
  }
  if (policy.defaultRouteId && enabled.some(route => route.id === policy.defaultRouteId)) {
    return policy;
  }
  const fallback = enabled[0]?.id;
  return {
    ...policy,
    defaultRouteId: fallback
  };
}

export function prepareRoutingPolicyPayload(draft: AssistantRoutingPolicy): AssistantRoutingPolicy {
  const routes: ModelRouteRule[] = draft.routes.map(route => ({
    id: route.id.trim(),
    name: route.name.trim(),
    when: route.when.trim(),
    agentId: route.agentId.trim(),
    ...(route.model?.trim() ? { model: route.model.trim() } : {}),
    ...(route.reasoningEffort?.trim() ? { reasoningEffort: route.reasoningEffort.trim() } : {}),
    enabled: route.enabled
  }));
  const defaultRouteId = draft.defaultRouteId?.trim() || undefined;
  const extraGuidance = draft.extraGuidance?.trim() || undefined;
  return {
    version: 1,
    enabled: draft.enabled,
    ...(draft.preset ? { preset: draft.preset } : {}),
    userOverrideFirst: draft.userOverrideFirst,
    fallbackMode: draft.fallbackMode,
    ...(defaultRouteId && routes.some(route => route.id === defaultRouteId) ? { defaultRouteId } : {}),
    routes,
    ...(extraGuidance ? { extraGuidance } : {}),
    ...(draft.updatedAt ? { updatedAt: draft.updatedAt } : {})
  };
}

export function validateRoutingPolicyDraft(
  draft: AssistantRoutingPolicy,
  agents: readonly Agent[] = []
): DraftValidationIssue[] {
  const issues: DraftValidationIssue[] = [];
  if (draft.routes.length > ROUTING_POLICY_MAX_ROUTES) {
    issues.push({
      field: 'routes',
      zh: `最多支持 ${ROUTING_POLICY_MAX_ROUTES} 条路由规则。`,
      en: `At most ${ROUTING_POLICY_MAX_ROUTES} routing rules are supported.`
    });
  }
  if ((draft.extraGuidance?.trim().length ?? 0) > ROUTING_POLICY_EXTRA_GUIDANCE_MAX_CHARS) {
    issues.push({
      field: 'extraGuidance',
      zh: `补充说明最多 ${ROUTING_POLICY_EXTRA_GUIDANCE_MAX_CHARS} 个字符。`,
      en: `Extra routing notes must be at most ${ROUTING_POLICY_EXTRA_GUIDANCE_MAX_CHARS} characters.`
    });
  }

  const agentMap = new Map(agents.map(agent => [agent.id, agent]));
  const seen = new Map<string, number>();

  draft.routes.forEach((route, index) => {
    const id = route.id.trim();
    if (!id) {
      issues.push({ routeIndex: index, field: 'id', zh: `第 ${index + 1} 条规则缺少路由 ID。`, en: `Route #${index + 1} is missing a Route ID.` });
    } else if (!ROUTE_ID_PATTERN.test(id)) {
      issues.push({
        routeIndex: index,
        field: 'id',
        zh: `路由 ID "${id}" 格式不合法（仅允许小写字母、数字、-、_，且以字母或数字开头）。`,
        en: `Route ID "${id}" is invalid (lowercase letters, digits, "-" or "_", starting with a letter/digit).`
      });
    } else {
      const lower = id.toLowerCase();
      if (seen.has(lower)) {
        issues.push({
          routeIndex: index,
          field: 'id',
          zh: `路由 ID "${id}" 与第 ${(seen.get(lower) ?? 0) + 1} 条规则重复。`,
          en: `Route ID "${id}" duplicates route #${(seen.get(lower) ?? 0) + 1}.`
        });
      } else {
        seen.set(lower, index);
      }
    }

    if (!route.name.trim()) {
      issues.push({ routeIndex: index, field: 'name', zh: `规则 "${id || `#${index + 1}`}" 缺少显示名称。`, en: `Route "${id || `#${index + 1}`}" needs a display name.` });
    }
    if (!route.agentId.trim()) {
      issues.push({ routeIndex: index, field: 'agentId', zh: `规则 "${id || `#${index + 1}`}" 必须选择一个 Agent。`, en: `Route "${id || `#${index + 1}`}" requires an Agent.` });
    } else if (draft.enabled && route.enabled && agents.length > 0) {
      const agent = agentMap.get(route.agentId.trim());
      if (!agent) {
        issues.push({
          routeIndex: index,
          field: 'agentId',
          zh: `启用规则 "${id || `#${index + 1}`}" 指向不存在的 Agent "${route.agentId}"。`,
          en: `Enabled route "${id || `#${index + 1}`}" references unknown agent "${route.agentId}".`
        });
      } else if (agent.disabled) {
        issues.push({
          routeIndex: index,
          field: 'agentId',
          zh: `启用规则 "${id || `#${index + 1}`}" 指向已停用的 Agent "${agent.name}"，请先切换 Agent 或停用该规则。`,
          en: `Enabled route "${id || `#${index + 1}`}" references disabled agent "${agent.name}".`
        });
      }
    }
  });

  if (draft.enabled && draft.fallbackMode === 'default_route') {
    const enabledRoutes = getEnabledRoutes(draft);
    if (enabledRoutes.length > 0) {
      const defaultRoute = draft.routes.find(route => route.id.trim() === draft.defaultRouteId?.trim());
      if (!defaultRoute || !defaultRoute.enabled) {
        issues.push({
          field: 'defaultRouteId',
          zh: '选择「使用默认路由」时必须指定一条已启用的默认规则。',
          en: 'Select an enabled default route when fallback behavior is "Use default route".'
        });
      }
    }
  }

  return issues;
}

export interface RouteHealthBadge {
  tone: 'error' | 'warning';
  zh: string;
  en: string;
}

/** Compute live inline health badges for a single route rule using configured agents and discovered models. */
export function computeRouteHealthBadges(
  route: ModelRouteRule,
  agents: readonly Agent[],
  modelsResult?: AgentModelsResult
): RouteHealthBadge[] {
  const badges: RouteHealthBadge[] = [];
  if (!agents.length) return badges;
  const agent = agents.find(item => item.id === route.agentId);
  if (!agent) {
    badges.push({
      tone: 'error',
      zh: `Agent "${route.agentId}" 不存在`,
      en: `Agent "${route.agentId}" not found`
    });
    return badges;
  }
  if (agent.disabled) {
    badges.push({
      tone: 'error',
      zh: `Agent 已停用`,
      en: 'Agent disabled'
    });
    return badges;
  }

  const trimmedModel = route.model?.trim();
  if (trimmedModel && modelsResult && modelsResult.models.length > 0) {
    const known = new Set<string>([
      ...modelsResult.models.map(item => item.id),
      ...(modelsResult.defaultModel ? [modelsResult.defaultModel] : []),
      ...(agent.extraModels ?? [])
    ]);
    if (!known.has(trimmedModel)) {
      badges.push({
        tone: 'warning',
        zh: `模型 "${trimmedModel}" 未在已发现列表中`,
        en: `Model "${trimmedModel}" not in discovered list`
      });
    }
  }

  const trimmedEffort = route.reasoningEffort?.trim();
  if (trimmedEffort && modelsResult && modelsResult.reasoningEfforts.length > 0) {
    const known = new Set<string>([
      ...modelsResult.reasoningEfforts.map(item => item.id),
      ...(modelsResult.defaultReasoningEffort ? [modelsResult.defaultReasoningEffort] : [])
    ]);
    if (!known.has(trimmedEffort)) {
      badges.push({
        tone: 'warning',
        zh: `思考深度 "${trimmedEffort}" 不在可选列表中`,
        en: `Effort "${trimmedEffort}" not in discovered options`
      });
    }
  }

  return badges;
}

export { DEFAULT_ROUTING_POLICY };
