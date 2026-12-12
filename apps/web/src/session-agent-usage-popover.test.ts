import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { AgentUsage, SessionUsageDetail } from './api';
import { TooltipProvider } from './HoverTooltip';
import { AgentQuotaView } from './AgentUsagePanel';
import { I18nProvider } from './i18n';
import { SessionAgentUsagePopover, SessionUsagePopoverBody } from './SessionAgentUsagePopover';

const noop = () => undefined;

const now = new Date(2026, 10, 27, 2, 0, 0).getTime();

const sampleQuota: AgentUsage = {
  status: 'available',
  plan: 'Max',
  source: 'Antigravity CLI',
  checkedAt: now - 2 * 60_000,
  windows: [
    { label: 'Gemini · 5 小时', usedPercent: 32, resetsAt: Math.floor(now / 1000) + 3 * 3600 + 25 * 60 },
    { label: 'Claude / GPT · 7 天', usedPercent: 86, resetsAt: Math.floor(now / 1000) + 2 * 86400 + 5 * 3600 }
  ]
};

const sampleSessionUsage: SessionUsageDetail = {
  sessionId: 'ses_demo',
  agentId: 'antigravity',
  totals: {
    inputTokens: 48_000,
    outputTokens: 12_500,
    cacheReadTokens: 32_000,
    cacheWriteTokens: 0,
    thoughtTokens: 4_200,
    totalTokens: 96_700,
    costUsd: 0.342,
    turnCount: 6,
    sessionCount: 1,
    totalGenerationMs: 282_000,
    totalDurationMs: 310_000,
    avgTps: 44.2,
    lastTps: 51.8
  },
  turns: []
};

function renderWithProviders(node: ReturnType<typeof createElement>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(TooltipProvider, null, node)
    )
  );
}

describe('顶栏 Agent「Token 用量 + 账号额度」聚合面板与设置额度卡片', () => {
  it('AgentQuotaView（设置卡片 & 顶栏嵌入）统一采用 SVG 圆环展示已用比例 + 重置倒计时 + 5 分钟缓存，彻底无丑表格', () => {
    for (const variant of ['card', 'embedded'] as const) {
      const html = renderWithProviders(
        createElement(AgentQuotaView, {
          agentId: 'antigravity',
          variant,
          data: sampleQuota,
          updatedAt: now - 2 * 60_000,
          now,
          onRefresh: noop
        })
      );

      expect(html).not.toContain('<table');
      expect(html).not.toContain('<thead');
      expect(html).not.toContain('<tr');
      expect(html).not.toContain('title="');
      expect(html).toContain('Max');
      expect(html).toContain('data-quota-ring-grid=""');
      expect(html).toContain('data-quota-ring=""');
      expect(html).toContain('Gemini · 5 小时');
      expect(html).toContain('data-used-percent="32"');
      expect(html).toContain('32%');
      expect(html).toContain('已用');
      expect(html).toContain('stroke-emerald-500');
      expect(html).toContain('3 小时 25 分后重置');
      expect(html).toContain('Claude / GPT · 7 天');
      expect(html).toContain('data-used-percent="86"');
      expect(html).toContain('86%');
      expect(html).toContain('stroke-amber-500');
      expect(html).toContain('2 天 5 小时后重置');
      expect(html).toContain('2 分钟前 · 01:58');
      expect(html).toContain('自动缓存 5 分钟');
      expect(html).toContain('aria-label="刷新 Antigravity 额度"');
    }
  });

  it('支持额度查询的 Agent：弹出小面板清晰分层展示本会话上下文/Token 与账号额度', () => {
    const html = renderWithProviders(
      createElement(SessionUsagePopoverBody, {
        agentId: 'antigravity',
        agentName: 'Google Antigravity',
        currentModel: 'gemini-4-neon',
        context: { used: 180_000, size: 1_000_000, compacted: 42_000, percentage: 18 },
        sessionUsage: sampleSessionUsage,
        quotaAgentId: 'antigravity',
        quotaSlot: createElement(AgentQuotaView, {
          agentId: 'antigravity',
          variant: 'embedded',
          data: sampleQuota,
          updatedAt: now - 2 * 60_000,
          now,
          onRefresh: noop
        }),
        onOpenDashboard: noop
      })
    );

    expect(html).not.toContain('<table');
    expect(html).toContain('Google Antigravity');
    expect(html).toContain('gemini-4-neon');
    // 第一层：本会话 Token / 上下文
    expect(html).toContain('本会话用量');
    expect(html).toContain('6 轮统计');
    expect(html).toContain('上下文窗口');
    expect(html).toContain('180k / 1.0m · 18%');
    expect(html).toContain('已累计压缩回收 42k tokens');
    expect(html).toContain('累计 Token');
    expect(html).toContain('97k');
    expect(html).toContain('缓存命中率');
    expect(html).toContain('40.0%');
    expect(html).toContain('data-session-cache-hit-rate=""');
    expect(html).toContain('$0.3420');
    expect(html).toContain('51.8 t/s');
    // 第二层：账号额度（圆环展示已用比例）
    expect(html).toContain('账号额度');
    expect(html).toContain('data-used-percent="32"');
    expect(html).toContain('32%');
    expect(html).toContain('消耗看板');
  });

  it('不支持额度查询的 Agent：仍优雅呈现本会话 Token 用量，不留空也不渲染突兀额度块', () => {
    const html = renderWithProviders(
      createElement(SessionUsagePopoverBody, {
        agentId: 'gemini',
        agentName: 'Gemini CLI',
        currentModel: 'gemini-2.5-pro',
        context: { used: 35_000, size: 200_000, percentage: 17.5 },
        sessionUsage: sampleSessionUsage,
        quotaAgentId: undefined,
        onOpenDashboard: noop
      })
    );

    expect(html).toContain('Gemini CLI');
    expect(html).toContain('本会话用量');
    expect(html).toContain('上下文窗口');
    expect(html).toContain('累计 Token');
    expect(html).toContain('当前 Agent 暂不支持账号额度查询');
    expect(html).toContain('消耗看板');
    expect(html).not.toContain('自动缓存 5 分钟');
  });

  it('顶栏轻巧触发入口展示 Agent 图标、名称、紧凑上下文环/Token 与无障碍 dialog 属性', () => {
    const html = renderWithProviders(
      createElement(SessionAgentUsagePopover, {
        sessionId: 'ses_demo',
        agentId: 'codex',
        agentName: 'Codex',
        currentModel: 'gpt-5',
        context: { used: 50_000, size: 200_000, percentage: 25 },
        sessionUsage: sampleSessionUsage
      })
    );

    expect(html).toContain('data-agent-usage-trigger=""');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('Codex');
    expect(html).toContain('97k');
    expect(html).toContain('<svg width="12" height="12"');
    expect(html).not.toContain('title="');
  });

  it('实时生成/等待/工具保持阶段均保持稳定占位、固定徽章宽高与单行说明，消除弹层上下左右跳动', () => {
    const states = [
      { tps: null, activeTool: false, phase: 'waiting' as const },
      { tps: 41.8, activeTool: false, phase: 'streaming' as const },
      { tps: 41.8, activeTool: true, phase: 'holding' as const },
      { tps: 128.4, activeTool: false, phase: 'holding' as const }
    ];

    for (const liveTps of states) {
      const html = renderWithProviders(
        createElement(SessionUsagePopoverBody, {
          agentId: 'antigravity',
          agentName: 'Google Antigravity',
          currentModel: 'gemini-4-neon',
          context: { used: 112_000, size: 1_000_000, percentage: 11.2 },
          liveTps,
          quotaAgentId: 'antigravity',
          onOpenDashboard: noop
        })
      );

      // 标题行固定 h-5，实时速率徽章固定 h-5 与 min-w-[100px]，防止位数或状态切换引起高度/宽度抖动
      expect(html).toContain('flex h-5 items-center justify-between');
      expect(html).toContain('data-live-tps-badge=""');
      expect(html).toContain('h-5 min-w-[100px]');
      // 「本轮生成中」卡片在 waiting / streaming / holding 全程保持挂载，避免下方账号额度整体跳动
      expect(html).toContain('data-session-tokens-card=""');
      expect(html).toContain('本轮生成中');
      // 底部说明固定单行 truncate + leading-4，避免工具态/流式态文案切换折行抖动
      expect(html).toContain('data-live-tps-note=""');
      expect(html).toContain('truncate text-[11px] leading-4');
    }

    // 顶栏触发器的实时速率同样预留固定最小宽度，防止右侧箭头与相邻按钮左右抖动
    const triggerHtml = renderWithProviders(
      createElement(SessionAgentUsagePopover, {
        sessionId: 'ses_demo',
        agentId: 'antigravity',
        agentName: 'Google Antigravity',
        currentModel: 'gemini-4-neon',
        context: { used: 112_000, size: 1_000_000, percentage: 11.2 },
        liveTps: { tps: 41.8, activeTool: false, phase: 'streaming' }
      })
    );
    expect(triggerHtml).toContain('data-trigger-live-tps=""');
    expect(triggerHtml).toContain('min-w-[82px]');
    expect(triggerHtml).toContain('~41.8 t/s');
  });

  it('无缓存数据时不误显示 0% 且不占冗余行；包含式口径与英文 i18n 均正确渲染缓存命中率', () => {
    const noCacheUsage: SessionUsageDetail = {
      ...sampleSessionUsage,
      totals: {
        ...sampleSessionUsage.totals,
        inputTokens: 12_000,
        outputTokens: 3_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        thoughtTokens: 0,
        totalTokens: 15_000
      }
    };
    const noCacheHtml = renderWithProviders(
      createElement(SessionUsagePopoverBody, {
        agentId: 'cursor',
        agentName: 'Cursor',
        context: { used: 15_000, size: 200_000, percentage: 7.5 },
        sessionUsage: noCacheUsage,
        onOpenDashboard: noop
      })
    );
    expect(noCacheHtml).not.toContain('data-session-cache-hit-rate=""');
    expect(noCacheHtml).not.toContain('缓存命中率');

    // 包含式口径（Codex JSONL：inputTokens=900 已含 cacheReadTokens=300 => 33.3%）+ 英文 i18n
    const inclusiveUsage: SessionUsageDetail = {
      ...sampleSessionUsage,
      agentId: 'codex',
      totals: {
        ...sampleSessionUsage.totals,
        inputTokens: 900,
        outputTokens: 210,
        cacheReadTokens: 300,
        cacheWriteTokens: 0,
        thoughtTokens: 60,
        totalTokens: 1_110
      }
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            TooltipProvider,
            null,
            createElement(SessionUsagePopoverBody, {
              agentId: 'codex',
              agentName: 'Codex',
              context: { used: 1_110, size: 200_000, percentage: 0.6 },
              sessionUsage: inclusiveUsage,
              onOpenDashboard: noop
            })
          )
        )
      )
    );
    expect(enHtml).toContain('data-session-cache-hit-rate=""');
    expect(enHtml).toContain('Cache Hit Rate');
    expect(enHtml).toContain('33.3%');
  });
});
