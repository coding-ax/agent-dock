import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Agent, NodeDescriptor } from './api';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider, setLocalePreference } from './i18n';
import { LOCAL_NODE_ID } from './nodes/node-routing';

let mockShellMode: 'desktop' | 'phone' = 'desktop';

vi.mock('./mobile/shell-mode', () => ({
  useActiveShellMode: () => mockShellMode
}));

import {
  DraftComposer,
  draftNodeStatusDotClass,
  formatDraftNodeTooltip,
  resolveSyncedDraftNodeId
} from './DraftComposer';

const CJK_RE = /[\u4e00-\u9fff]/;
const nowIso = '2026-12-28T07:00:00.000Z';
const srcDir = dirname(fileURLToPath(import.meta.url));

const LOCAL_AGENTS: Agent[] = [
  {
    id: 'codex',
    name: 'Codex Local',
    command: 'codex',
    args: [],
    protocol: 'acp',
    env: {},
    permissionMode: 'ask',
    timeout: 600,
    capabilities: { pause: false, resume: true },
    builtin: true
  }
];

const LOCAL_ONLY_NODES: NodeDescriptor[] = [
  {
    id: LOCAL_NODE_ID,
    name: 'Local Mac',
    isLocal: true,
    transport: 'local',
    status: 'online',
    capabilities: { platform: 'darwin', arch: 'arm64', hostname: 'mac.local', agents: [] },
    cachedSessionCount: 1,
    tags: [],
    createdAt: nowIso,
    updatedAt: nowIso
  }
];

const FEDERATED_NODES: NodeDescriptor[] = [
  ...LOCAL_ONLY_NODES,
  {
    id: 'node_mac',
    name: 'Mac Studio',
    isLocal: false,
    transport: 'direct',
    status: 'online',
    latencyMs: 18,
    capabilities: {
      platform: 'darwin',
      arch: 'arm64',
      hostname: 'studio.local',
      defaultCwd: '/srv/remote-app',
      agents: [{ id: 'claude-remote', name: 'Remote Claude', model: 'claude-sonnet-4-6' }]
    },
    cachedSessionCount: 3,
    tags: [],
    createdAt: nowIso,
    updatedAt: nowIso
  },
  {
    id: 'node_gpu',
    name: 'GPU Worker',
    isLocal: false,
    transport: 'tunnel',
    status: 'connecting',
    capabilities: { platform: 'linux', arch: 'x64', hostname: 'gpu-1', agents: [] },
    cachedSessionCount: 0,
    tags: [],
    createdAt: nowIso,
    updatedAt: nowIso
  },
  {
    id: 'node_nas',
    name: 'Home NAS',
    isLocal: false,
    transport: 'direct',
    status: 'offline',
    capabilities: { platform: 'linux', arch: 'x64', hostname: 'nas-q4', agents: [] },
    cachedSessionCount: 0,
    tags: [],
    createdAt: nowIso,
    updatedAt: nowIso
  }
];

function renderDraft(options: {
  shellMode?: 'desktop' | 'phone';
  locale?: 'zh-CN' | 'en-US';
  nodes?: NodeDescriptor[];
  defaultNodeId?: string;
  companion?: { sessionId: string; agentId: string; name: string; onSent(): void };
} = {}) {
  mockShellMode = options.shellMode ?? 'desktop';
  const locale = options.locale ?? 'zh-CN';
  setLocalePreference(locale);
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } }
  });
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client: qc },
      createElement(I18nProvider, { locale },
        createElement(TooltipProvider, null,
          createElement(DraftComposer, {
            agents: LOCAL_AGENTS,
            sessions: [],
            nodes: options.nodes,
            defaultNodeId: options.defaultNodeId,
            companion: options.companion,
            onCreated: () => undefined
          })
        )
      )
    )
  );
}

afterEach(() => {
  mockShellMode = 'desktop';
  setLocalePreference('zh-CN');
});

describe('DraftComposer multi-node federation picker (desktop & mobile v2.2)', () => {
  it('renders node picker directly visible on desktop when remote nodes exist, with v2.2 tokens and zero native selects', () => {
    const html = renderDraft({ shellMode: 'desktop', nodes: FEDERATED_NODES });
    expect(html).toContain('data-testid="draft-node-selector"');
    expect(html).toContain('data-testid="draft-node-selector-icon"');
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('data-testid="draft-node-option-local"');
    expect(html).toContain('data-testid="draft-node-option-node_mac"');
    expect(html).toContain('data-testid="draft-node-option-node_gpu"');
    expect(html).toContain('data-testid="draft-node-option-node_nas"');
    expect(html).toContain('Mac Studio');
    expect(html).toContain('Home NAS');
    expect(html).toContain('连接中');
    expect(html).toContain('离线');
    // Offline & connecting nodes are disabled while online nodes remain enabled
    expect(html).toMatch(/disabled=""[^>]*data-testid="draft-node-option-node_nas"/);
    expect(html).toMatch(/disabled=""[^>]*data-testid="draft-node-option-node_gpu"/);
    expect(html).not.toMatch(/disabled=""[^>]*data-testid="draft-node-option-node_mac"/);
    // Uses v2.2 semantic tokens instead of raw emerald/arbitrary font sizes
    const selectorHtml = html.slice(html.indexOf('data-testid="draft-node-selector"'), html.indexOf('data-composer-card=""'));
    expect(selectorHtml).toContain('bg-success');
    expect(selectorHtml).toContain('bg-warning');
    expect(selectorHtml).toContain('text-caption');
    expect(selectorHtml).not.toContain('bg-emerald-500');
    expect(selectorHtml).not.toMatch(/text-\[(?:10\.5|11\.5|12)px\]/);
    expect(selectorHtml).not.toMatch(/<select[\s>]/i);
  });

  it('renders node picker directly visible above the mobile PhoneShell composer (390px parity)', () => {
    const html = renderDraft({ shellMode: 'phone', nodes: FEDERATED_NODES });
    expect(html).toContain('data-testid="draft-node-selector"');
    expect(html).toContain('data-testid="draft-node-option-local"');
    expect(html).toContain('data-testid="draft-node-option-node_mac"');
    expect(html).toContain('data-testid="phone-composer-wrap"');
    expect(html).toContain('data-testid="phone-composer-header"');
    expect(html).toContain('data-testid="phone-chip-model"');
    expect(html.indexOf('data-testid="draft-node-selector"')).toBeLessThan(html.indexOf('data-testid="phone-composer-wrap"'));
  });

  it('links selected remote node to remote agent and workspace display on desktop and mobile', () => {
    const desktopHtml = renderDraft({
      shellMode: 'desktop',
      nodes: FEDERATED_NODES,
      defaultNodeId: 'node_mac'
    });
    expect(desktopHtml).toMatch(/aria-checked="true"[^>]*data-testid="draft-node-option-node_mac"/);
    expect(desktopHtml).toMatch(/aria-checked="false"[^>]*data-testid="draft-node-option-local"/);
    // Agent trigger and workspace trigger switch to remote node capabilities
    expect(desktopHtml).toContain('Remote Claude');
    expect(desktopHtml).toContain('remote-app');

    const mobileHtml = renderDraft({
      shellMode: 'phone',
      nodes: FEDERATED_NODES,
      defaultNodeId: 'node_mac'
    });
    expect(mobileHtml).toMatch(/aria-checked="true"[^>]*data-testid="draft-node-option-node_mac"/);
    expect(mobileHtml).toContain('data-testid="model-vendor-logo-anthropic"');
  });

  it('stays hidden in single-node mode and companion mode to keep zero noise', () => {
    const singleNodeHtml = renderDraft({ shellMode: 'desktop', nodes: LOCAL_ONLY_NODES });
    expect(singleNodeHtml).not.toContain('data-testid="draft-node-selector"');

    const companionHtml = renderDraft({
      shellMode: 'desktop',
      nodes: FEDERATED_NODES,
      companion: { sessionId: 'ses_main', agentId: 'codex', name: 'Mochi', onSent: () => undefined }
    });
    expect(companionHtml).not.toContain('data-testid="draft-node-selector"');
  });

  it('renders clean bilingual en-US labels and tooltips with zero CJK leaks', () => {
    const enHtml = renderDraft({
      shellMode: 'desktop',
      locale: 'en-US',
      nodes: FEDERATED_NODES
    });
    const selectorHtml = enHtml.slice(enHtml.indexOf('data-testid="draft-node-selector"'), enHtml.indexOf('data-composer-card=""'));
    expect(selectorHtml).toContain('Local');
    expect(selectorHtml).toContain('Mac Studio');
    expect(selectorHtml).toContain('Offline');
    expect(selectorHtml).toContain('Connecting');
    expect(CJK_RE.test(selectorHtml), `en-US draft-node-selector leaked CJK: ${selectorHtml}`).toBe(false);

    const enL = (_zh: string, en: string) => en;
    const zhL = (zh: string, _en: string) => zh;
    for (const node of FEDERATED_NODES) {
      const enTip = formatDraftNodeTooltip(node, enL);
      expect(CJK_RE.test(enTip)).toBe(false);
      expect(formatDraftNodeTooltip(node, zhL).length).toBeGreaterThan(0);
    }
    expect(formatDraftNodeTooltip(FEDERATED_NODES[1]!, enL)).toContain('macOS');
    expect(formatDraftNodeTooltip(FEDERATED_NODES[1]!, enL)).toContain('18ms');
    expect(draftNodeStatusDotClass(FEDERATED_NODES[0]!)).toBe('bg-success');
    expect(draftNodeStatusDotClass(FEDERATED_NODES[1]!)).toBe('bg-success');
    expect(draftNodeStatusDotClass(FEDERATED_NODES[2]!)).toBe('bg-warning');
    expect(draftNodeStatusDotClass(FEDERATED_NODES[3]!)).toBe('bg-zinc-400');
    expect(draftNodeStatusDotClass({ ...FEDERATED_NODES[3]!, status: 'revoked' })).toBe('bg-danger');
  });

  it('preserves user manual node selection across 15s polling refreshes while still syncing on defaultNodeId changes or offline fallback', () => {
    // 1. Sidebar defaultNodeId='node_mac', user manually switches back to 'local', then 15s poll returns a new nodes array reference
    const polledNodes = FEDERATED_NODES.map(n => ({ ...n }));
    const afterPoll = resolveSyncedDraftNodeId({
      selectedNodeId: LOCAL_NODE_ID,
      defaultNodeId: 'node_mac',
      prevDefaultNodeId: 'node_mac',
      syncedDefaultNodeId: 'node_mac',
      userPicked: true,
      hasRemote: true,
      nodes: polledNodes
    });
    expect(afterPoll.nextNodeId).toBe(LOCAL_NODE_ID);
    expect(afterPoll.nextUserPicked).toBe(true);

    // 2. Sidebar defaultNodeId explicitly changes from 'node_mac' to 'local' -> syncs
    const afterSidebarChange = resolveSyncedDraftNodeId({
      selectedNodeId: 'node_mac',
      defaultNodeId: LOCAL_NODE_ID,
      prevDefaultNodeId: 'node_mac',
      syncedDefaultNodeId: 'node_mac',
      userPicked: true,
      hasRemote: true,
      nodes: polledNodes
    });
    expect(afterSidebarChange.nextNodeId).toBe(LOCAL_NODE_ID);
    expect(afterSidebarChange.nextSyncedDefaultNodeId).toBe(LOCAL_NODE_ID);

    // 3. Selected remote node goes offline -> automatically falls back to local
    const offlineMacNodes = FEDERATED_NODES.map(n => (n.id === 'node_mac' ? { ...n, status: 'offline' as const } : n));
    const afterOffline = resolveSyncedDraftNodeId({
      selectedNodeId: 'node_mac',
      defaultNodeId: undefined,
      prevDefaultNodeId: undefined,
      syncedDefaultNodeId: undefined,
      userPicked: true,
      hasRemote: true,
      nodes: offlineMacNodes
    });
    expect(afterOffline.nextNodeId).toBe(LOCAL_NODE_ID);

    // 4. Remote nodes removed -> resets to local
    const afterNoRemote = resolveSyncedDraftNodeId({
      selectedNodeId: 'node_mac',
      defaultNodeId: 'node_mac',
      prevDefaultNodeId: 'node_mac',
      syncedDefaultNodeId: 'node_mac',
      userPicked: true,
      hasRemote: false,
      nodes: LOCAL_ONLY_NODES
    });
    expect(afterNoRemote.nextNodeId).toBe(LOCAL_NODE_ID);
  });

  it('guards end-to-end node prop plumbing across App, HomeStage, PhoneShell, and DraftComposer submission', () => {
    const appSrc = readFileSync(join(srcDir, 'App.tsx'), 'utf8');
    const homeSrc = readFileSync(join(srcDir, 'companion', 'HomeStage.tsx'), 'utf8');
    const phoneSrc = readFileSync(join(srcDir, 'mobile', 'PhoneShell.tsx'), 'utf8');
    const draftSrc = readFileSync(join(srcDir, 'DraftComposer.tsx'), 'utf8');

    expect(appSrc).toContain('nodes={hasRemote ? allNodes : undefined}');
    expect(appSrc).toContain("defaultNodeId={hasRemote && nodeFilter !== 'all' ? nodeFilter : undefined}");
    expect(homeSrc).toContain('nodes={nodes}');
    expect(homeSrc).toContain('defaultNodeId={defaultNodeId}');
    expect(phoneSrc).toContain('nodes={nodes}');
    expect(phoneSrc).toContain('defaultNodeId={defaultNodeId}');
    expect(draftSrc).toContain('api.agentsForNode(effectiveNodeId)');
    expect(draftSrc).toContain('api.systemCapabilitiesForNode(effectiveNodeId)');
    expect(draftSrc).toContain('api.projectsForNode(effectiveNodeId)');
    expect(draftSrc).toContain('api.create({');
    expect(draftSrc).toContain('targetNodeOption');
  });
});
