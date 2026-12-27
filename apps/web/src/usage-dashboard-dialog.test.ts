import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { Agent, UsageBreakdown, UsageInsights } from './api';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider } from './i18n';
import { UsageDashboardDialog } from './UsageDashboardDialog';

const here = dirname(fileURLToPath(import.meta.url));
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

function renderDashboard(insights: UsageInsights, breakdown: UsageBreakdown, locale: 'zh-CN' | 'en-US' = 'zh-CN') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const baseParams = { from: localDateStr(-6), to: localDateStr(0) };
  client.setQueryData(['usage-insights', { ...baseParams, granularity: 'auto', top: 5 }], insights);
  client.setQueryData(['usage-breakdown', 'project', baseParams], breakdown);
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

describe('消耗看板 v2（UsageDashboardDialog）渲染与静态守卫', () => {
  it('apps/web/src/usage-dashboard/** 静态守卫：零「默认模型」、零「ACP」、零十六进制色值与 rgba( 硬编码', () => {
    const dashboardDir = join(here, 'usage-dashboard');
    const files = readdirSync(dashboardDir).filter(f => (f.endsWith('.ts') || f.endsWith('.tsx')) && !f.includes('.test.'));
    expect(files.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of files) {
      const full = join(dashboardDir, file);
      const rel = relative(here, full);
      const content = readFileSync(full, 'utf8');
      if (content.includes('默认模型')) violations.push(`${rel}: contains 默认模型`);
      if (/\bACP\b/.test(content)) violations.push(`${rel}: contains ACP`);
      const hexMatches = content.match(/#[0-9a-fA-F]{3,8}\b/g);
      if (hexMatches?.length) violations.push(`${rel}: contains hex colors (${hexMatches.join(', ')})`);
      if (content.includes('rgba(')) violations.push(`${rel}: contains rgba(`);
    }
    expect(violations).toEqual([]);
  });

  it('无卡片 5 项 KPI 带、缓存命中率、首字延迟 P50、效率条、热力图与精修明细表在中英双语下正确渲染', () => {
    const buckets = Array.from({ length: 7 }, (_, i) => localDateStr(-6 + i));
    const insights: UsageInsights = {
      range: { from: buckets[0], to: buckets[6], granularity: 'day', buckets },
      kpis: {
        current: {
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
          avgTps: 50.0,
          ttftP50Ms: 8200,
          ttftP90Ms: 21400,
          avgDurationMs: 50000
        },
        previous: {
          inputTokens: 80_000,
          outputTokens: 20_000,
          cacheReadTokens: 300_000,
          cacheWriteTokens: 0,
          thoughtTokens: 0,
          totalTokens: 400_000,
          totalInputTokens: 380_000,
          cacheHitRate: 78.9,
          costUsd: 0.9,
          turnCount: 10,
          sessionCount: 2,
          totalGenerationMs: 400_000,
          totalDurationMs: 500_000,
          avgTps: 50.0,
          ttftP50Ms: 9500,
          ttftP90Ms: 24000,
          avgDurationMs: 50000
        },
        spark: [50_000, 75_000, 60_000, 90_000, 80_000, 100_000, 70_000]
      },
      composition: {
        model: [
          {
            key: 'gemini-4-neon',
            label: 'Gemini 4 Neon',
            sublabel: 'Google Antigravity',
            kind: 'item',
            totalTokens: 425_000,
            turnCount: 10,
            costUsd: 1.0,
            share: 0.81,
            cacheHitRate: 88.9,
            avgTps: 55.2
          },
          {
            key: '__unrecorded__',
            label: 'Model not recorded',
            sublabel: 'Codex',
            kind: 'unrecorded',
            totalTokens: 100_000,
            turnCount: 2,
            costUsd: 0.25,
            share: 0.19,
            agents: [{ agentId: 'codex', label: 'Codex', totalTokens: 100_000 }]
          }
        ],
        agent: [
          { key: 'antigravity', label: 'Google Antigravity', kind: 'item', totalTokens: 525_000, turnCount: 12, costUsd: 1.25, share: 1 }
        ],
        project: [
          { key: '/repo/cached', label: 'agent-dock', kind: 'item', totalTokens: 525_000, turnCount: 12, costUsd: 1.25, share: 1 }
        ]
      },
      series: {
        byModel: [
          { key: '__unrecorded__', label: 'Model not recorded', kind: 'unrecorded', values: [10_000, 15_000, 10_000, 20_000, 15_000, 20_000, 10_000] },
          { key: 'gemini-4-neon', label: 'Gemini 4 Neon', kind: 'item', values: [40_000, 60_000, 50_000, 70_000, 65_000, 80_000, 60_000] }
        ],
        byAgent: [
          { key: 'antigravity', label: 'Google Antigravity', kind: 'item', values: [50_000, 75_000, 60_000, 90_000, 80_000, 100_000, 70_000] }
        ],
        byTokenType: {
          freshInput: [10_000, 15_000, 10_000, 20_000, 15_000, 15_000, 15_000],
          cacheRead: [35_000, 55_000, 45_000, 65_000, 60_000, 80_000, 60_000],
          cacheWrite: [0, 0, 0, 0, 0, 0, 0],
          output: [5_000, 5_000, 5_000, 5_000, 5_000, 5_000, 5_000],
          thought: [0, 0, 0, 0, 0, 0, 0]
        },
        cacheHitRate: [77.8, 78.6, 81.8, 76.5, 80.0, 84.2, 80.0],
        turns: [1, 2, 1, 2, 2, 2, 2]
      },
      efficiency: [
        {
          key: 'gemini-4-neon',
          label: 'Gemini 4 Neon',
          kind: 'item',
          freshInputTokens: 50_000,
          cacheReadTokens: 400_000,
          cacheWriteTokens: 0,
          outputTokens: 25_000,
          thoughtTokens: 8_000,
          totalInputTokens: 450_000,
          cacheHitRate: 88.9,
          avgTps: 55.2,
          turnCount: 10,
          latency: { ttftP50Ms: 7900, ttftP90Ms: 19200, avgDurationMs: 42000 }
        },
        {
          key: '__unrecorded__',
          label: 'Model not recorded',
          kind: 'unrecorded',
          freshInputTokens: 50_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 10_000,
          thoughtTokens: 0,
          totalInputTokens: 50_000,
          cacheHitRate: null,
          avgTps: null,
          turnCount: 2,
          latency: { ttftP50Ms: null, ttftP90Ms: null, avgDurationMs: null }
        }
      ],
      activity: {
        turns: Array.from({ length: 7 }, () => Array.from({ length: 24 }, (_, h) => (h === 14 ? 3 : 0))),
        tokens: Array.from({ length: 7 }, () => Array.from({ length: 24 }, (_, h) => (h === 14 ? 50_000 : 0)))
      },
      coverage: { totalTurns: 12, withModel: 10, withCost: 8, withTiming: 10 }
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
            avgTps: 50.0,
            ttftP50Ms: 7900,
            ttftP90Ms: 19200,
            avgDurationMs: 45000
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
            avgTps: 50.0,
            ttftP50Ms: null,
            ttftP90Ms: null,
            avgDurationMs: 60000
          }
        }
      ]
    };

    const zhHtml = renderDashboard(insights, breakdown, 'zh-CN');
    expect(zhHtml).toContain('data-testid="usage-kpi-strip"');
    expect(zhHtml).toContain('data-testid="usage-donut-metric-switch"');
    expect(zhHtml).toContain('525K');
    expect(zhHtml).toContain('80.0%');
    expect(zhHtml).toContain('8.2s');
    expect(zhHtml).toContain('未记录模型');
    expect(zhHtml).toContain('data-testid="usage-activity-heatmap"');
    expect(zhHtml).toContain('data-row-cache-hit-rate=""');
    expect(zhHtml).toContain('88.9%');
    // 顶部 Header 删去冗余副标题，且不含「默认模型」与技术黑话 ACP
    expect(zhHtml).not.toContain('默认模型');
    expect(zhHtml).not.toContain('ACP');

    const enHtml = renderDashboard(insights, breakdown, 'en-US');
    expect(enHtml).toContain('Usage Dashboard');
    expect(enHtml).toContain('Model not recorded');
    expect(enHtml).toContain('First Token P50');
    expect(enHtml).not.toContain('默认模型');
    expect(/[\u4e00-\u9fff]/.test(enHtml), `en-US leaked CJK: ${enHtml}`).toBe(false);
  });

  it('无数据区间展示简洁空态与「看全部时间」按钮，且范围 < 3 天时不渲染热力图', () => {
    const emptyInsights: UsageInsights = {
      range: { from: localDateStr(0), to: localDateStr(0), granularity: 'hour', buckets: [] },
      kpis: {
        current: {
          inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0,
          totalTokens: 0, totalInputTokens: 0, cacheHitRate: null, costUsd: 0, turnCount: 0,
          sessionCount: 0, totalGenerationMs: 0, totalDurationMs: 0, avgTps: null,
          ttftP50Ms: null, ttftP90Ms: null, avgDurationMs: null
        },
        previous: null,
        spark: []
      },
      composition: { model: [], agent: [], project: [] },
      series: {
        byModel: [],
        byAgent: [],
        byTokenType: { freshInput: [], cacheRead: [], cacheWrite: [], output: [], thought: [] },
        cacheHitRate: [],
        turns: []
      },
      efficiency: [],
      activity: null,
      coverage: { totalTurns: 0, withModel: 0, withCost: 0, withTiming: 0 }
    };
    const emptyBreakdown: UsageBreakdown = { groupBy: 'project', items: [] };

    const html = renderDashboard(emptyInsights, emptyBreakdown, 'zh-CN');
    expect(html).toContain('这段时间没有用量');
    expect(html).toContain('看全部时间');
    expect(html).not.toContain('usage-activity-heatmap');
  });
});
