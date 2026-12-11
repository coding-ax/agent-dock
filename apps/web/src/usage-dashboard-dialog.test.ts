import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { Agent, UsageBreakdown, UsageSummary } from './api';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider } from './i18n';
import { UsageDashboardDialog } from './UsageDashboardDialog';

const noop = () => undefined;

const sampleAgents: Agent[] = [
  {
    id: 'antigravity',
    name: 'Google Antigravity',
    command: 'agy',
    args: [],
    protocol: 'acp',
    engine: 'acpx',
    cwd: '/repo',
    env: {},
    permissionMode: 'full-trust',
    timeout: 300,
    capabilities: { pause: true, resume: true },
    builtin: true
  }
];

function localDateStr(offsetDays: number): string {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function renderDashboard(summary: UsageSummary, breakdown: UsageBreakdown, locale: 'zh-CN' | 'en-US' = 'zh-CN') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const queryParams = { from: localDateStr(-6), to: localDateStr(0) };
  client.setQueryData(['usage-summary', queryParams], summary);
  client.setQueryData(['usage-breakdown', 'project', queryParams], breakdown);
  return renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale },
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          TooltipProvider,
          null,
          createElement(UsageDashboardDialog, {
            agents: sampleAgents,
            onClose: noop,
            onOpenSession: noop
          })
        )
      )
    )
  );
}

describe('消耗看板（UsageDashboardDialog）缓存命中率展示', () => {
  it('有缓存命中数据时在总消耗 KPI 卡片与明细表中清晰展示缓存命中率，无缓存行优雅显示 —', () => {
    const summary: UsageSummary = {
      totals: {
        inputTokens: 100_000,
        outputTokens: 25_000,
        cacheReadTokens: 400_000,
        cacheWriteTokens: 0,
        thoughtTokens: 8_000,
        totalTokens: 525_000,
        totalInputTokens: 500_000,
        cacheHitRate: 80.0,
        costUsd: 1.25,
        turnCount: 12,
        sessionCount: 3,
        totalGenerationMs: 500_000,
        totalDurationMs: 600_000,
        avgTps: 50.0
      },
      daily: [
        {
          date: localDateStr(0),
          inputTokens: 100_000,
          outputTokens: 25_000,
          cacheReadTokens: 400_000,
          cacheWriteTokens: 0,
          thoughtTokens: 8_000,
          totalTokens: 525_000,
          totalInputTokens: 500_000,
          cacheHitRate: 80.0,
          costUsd: 1.25,
          turnCount: 12,
          avgTps: 50.0
        }
      ]
    };

    const breakdown: UsageBreakdown = {
      groupBy: 'project',
      items: [
        {
          key: '/repo/cached',
          label: 'agent-dock',
          totals: {
            inputTokens: 50_000,
            outputTokens: 15_000,
            cacheReadTokens: 400_000,
            cacheWriteTokens: 0,
            thoughtTokens: 5_000,
            totalTokens: 465_000,
            totalInputTokens: 450_000,
            cacheHitRate: 88.9,
            costUsd: 1.0,
            turnCount: 8,
            sessionCount: 2,
            totalGenerationMs: 300_000,
            totalDurationMs: 360_000,
            avgTps: 50.0
          }
        },
        {
          key: '/repo/nocache',
          label: 'plain-proj',
          totals: {
            inputTokens: 50_000,
            outputTokens: 10_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            thoughtTokens: 0,
            totalTokens: 60_000,
            totalInputTokens: 50_000,
            cacheHitRate: null,
            costUsd: 0.25,
            turnCount: 4,
            sessionCount: 1,
            totalGenerationMs: 200_000,
            totalDurationMs: 240_000,
            avgTps: 50.0
          }
        }
      ]
    };

    const zhHtml = renderDashboard(summary, breakdown, 'zh-CN');
    expect(zhHtml).toContain('data-kpi-cache-hit-rate=""');
    expect(zhHtml).toContain('缓存命中率 80.0%');
    expect(zhHtml).toContain('>缓存命中率</th>');
    expect(zhHtml).toContain('88.9%');
    // 无缓存行显示 — 而非误导性的 0.0%
    expect(zhHtml).not.toContain('>0.0%<');
    expect(zhHtml).toContain('data-row-cache-hit-rate=""><span class="text-zinc-400">—</span>');

    const enHtml = renderDashboard(summary, breakdown, 'en-US');
    expect(enHtml).toContain('Cache Hit 80.0%');
    expect(enHtml).toContain('>Cache Hit</th>');
    expect(enHtml).toContain('88.9%');
  });

  it('全部记录均无缓存数据时隐藏 KPI 徽章与明细表缓存命中率列，不占冗余空间', () => {
    const emptyCacheTotals = {
      inputTokens: 40_000,
      outputTokens: 10_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      thoughtTokens: 0,
      totalTokens: 50_000,
      totalInputTokens: 40_000,
      cacheHitRate: null,
      costUsd: 0.2,
      turnCount: 3,
      sessionCount: 1,
      totalGenerationMs: 100_000,
      totalDurationMs: 120_000,
      avgTps: 100.0
    };
    const summary: UsageSummary = { totals: emptyCacheTotals, daily: [] };
    const breakdown: UsageBreakdown = {
      groupBy: 'project',
      items: [{ key: '/repo/plain', label: 'plain', totals: emptyCacheTotals }]
    };

    const html = renderDashboard(summary, breakdown, 'zh-CN');
    expect(html).not.toContain('data-kpi-cache-hit-rate=""');
    expect(html).not.toContain('缓存命中率');
    expect(html).not.toContain('data-row-cache-hit-rate=""');
  });
});
