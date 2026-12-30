import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SelfUpdateStatus } from './api';

let currentStatus: SelfUpdateStatus = {
  currentVersion: '0.4.61',
  distTag: 'latest',
  latestVersion: '0.4.62',
  updateAvailable: true,
  canUpdate: true,
  updating: false,
  runtime: 'daemon'
};

vi.mock('./api', () => ({
  api: {
    selfUpdateStatus: vi.fn(async () => currentStatus),
    startSelfUpdate: vi.fn(async () => currentStatus)
  }
}));
vi.mock('@tanstack/react-query', async importOriginal => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQuery: () => ({ data: currentStatus, refetch: vi.fn(), isPending: false })
}));
vi.mock('react-dom', async importOriginal => ({
  ...(await importOriginal<typeof import('react-dom')>()),
  createPortal: (node: unknown) => node
}));
vi.mock('./Toast', () => ({
  useToast: () => ({ toast: null, show: () => undefined })
}));
vi.mock('./desktop-update', async importOriginal => ({
  ...(await importOriginal<typeof import('./desktop-update')>()),
  desktopUpdateApi: () => undefined,
  useDesktopUpdate: () => ({ api: undefined, state: undefined, installing: false, check: vi.fn(), download: vi.fn(), install: vi.fn() })
}));
vi.mock('./DesktopUpdateNotice', () => ({ DesktopUpdateNotice: () => null }));
vi.mock('./KeepAwakeToggle', () => ({ KeepAwakeToggle: () => null, KeepAwakeMenuButton: () => null }));
vi.mock('./ThemeToggle', () => ({ ThemeSegmented: () => null, QuickThemeToggleButton: () => null }));
vi.mock('./useModalFocusTrap', () => ({ useModalFocusTrap: () => undefined }));

import { I18nProvider, resetLocaleForTest } from './i18n';
import { TooltipProvider } from './HoverTooltip';
import { SelfUpdateNotice } from './SelfUpdateNotice';
import { SelfUpdateProgressPanel } from './SelfUpdateProgressPanel';
import { SettingsMenu } from './SettingsMenu';
import { QuickUpdateConfirmDialog } from './UpdateConfirmDialog';
import {
  resetSelfUpdateClientState,
  setSelfUpdateFailure,
  setSelfUpdateWatch,
  SLOW_UPDATE_HINT_MS
} from './self-update-progress';

const CJK_RE = /[\u4e00-\u9fff]/;
const INTERNAL_JARGON_RE = /\b(daemon|launchd|systemd-run|JSONL|ACPX|SQLite)\b/i;

function render(element: ReturnType<typeof createElement>, locale: 'zh-CN' | 'en-US' = 'zh-CN') {
  vi.stubGlobal('document', { body: {}, documentElement: { lang: locale } });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        I18nProvider,
        { locale },
        createElement(TooltipProvider, null, element)
      )
    )
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetSelfUpdateClientState();
  resetLocaleForTest('system', 'zh-CN');
  currentStatus = {
    currentVersion: '0.4.61',
    distTag: 'latest',
    latestVersion: '0.4.62',
    updateAvailable: true,
    canUpdate: true,
    updating: false,
    runtime: 'daemon'
  };
});

describe('SelfUpdateProgressPanel & Issue #224 UI surfaces', () => {
  it('renders 4-stage stepper, live elapsed time from server startedAt, and collapsible sanitized log in zh-CN and CJK-free en-US', () => {
    const startedAt = Date.now() - 85_000;
    currentStatus = {
      ...currentStatus,
      updating: true,
      progress: {
        phase: 'installing',
        targetVersion: '0.4.62',
        startedAt,
        updatedAt: Date.now(),
        alive: true,
        logTail: ['[update] Downloading @agent-dock/cli@0.4.62', 'npm http fetch GET 200 ok'],
        logTruncated: false
      }
    };

    const zhHtml = render(createElement(SelfUpdateNotice, { enabled: true }), 'zh-CN');
    expect(zhHtml).toContain('data-testid="self-update-progress-panel"');
    expect(zhHtml).toContain('data-update-phase="installing"');
    expect(zhHtml).toContain('正在下载并安装新版本…');
    expect(zhHtml).toContain('data-testid="self-update-stepper"');
    expect(zhHtml).toContain('检查版本');
    expect(zhHtml).toContain('下载安装');
    expect(zhHtml).toContain('校验');
    expect(zhHtml).toContain('重启');
    expect(zhHtml).toContain('data-testid="self-update-elapsed"');
    expect(zhHtml).toContain('01:25');
    expect(zhHtml).toContain('data-testid="self-update-log-toggle"');
    expect(zhHtml).toContain('查看更新日志');
    expect(zhHtml).toContain('aria-expanded="false"');
    expect(zhHtml).not.toContain('data-testid="self-update-slow-hint"');
    expect(zhHtml).not.toMatch(INTERNAL_JARGON_RE);

    const enHtml = render(createElement(SelfUpdateNotice, { enabled: true }), 'en-US');
    expect(enHtml).toContain('Downloading &amp; installing…');
    expect(enHtml).toContain('View update log');
    expect(enHtml).toContain('01:25');
    expect(CJK_RE.test(enHtml), `en-US leaked CJK: ${enHtml}`).toBe(false);
    expect(enHtml).not.toMatch(INTERNAL_JARGON_RE);
  });

  it('shows honest slow-network hint after 5 minutes instead of failing while install is still alive', () => {
    const startedAt = Date.now() - (SLOW_UPDATE_HINT_MS + 45_000);
    const status: SelfUpdateStatus = {
      ...currentStatus,
      updating: true,
      progress: {
        phase: 'installing',
        targetVersion: '0.4.62',
        startedAt,
        updatedAt: Date.now(),
        alive: true,
        logTail: ['npm http fetch GET 200 ...']
      }
    };

    const zhHtml = render(createElement(SelfUpdateProgressPanel, { status, client: { starting: false } }), 'zh-CN');
    expect(zhHtml).toContain('data-testid="self-update-slow-hint"');
    expect(zhHtml).toContain('仍在安装中，网络较慢可继续等待或展开日志查看进度');
    expect(zhHtml).toContain('05:45');
    expect(zhHtml).not.toContain('data-testid="self-update-error-panel"');

    const enHtml = render(createElement(SelfUpdateProgressPanel, { status, client: { starting: false } }), 'en-US');
    expect(enHtml).toContain('data-testid="self-update-slow-hint"');
    expect(enHtml).toContain('Still installing');
    expect(CJK_RE.test(enHtml)).toBe(false);
  });

  it('shows distinct reconnecting state during service restart outage window', () => {
    const startedAt = Date.now() - 120_000;
    const client = {
      starting: false,
      watch: {
        fromVersion: '0.4.61',
        targetVersion: '0.4.62',
        startedAt,
        lastPhase: 'restarting' as const,
        disconnectedSince: Date.now() - 6_000,
        lastLogTail: ['[update] Restarting AgentDock service...']
      }
    };
    const zhHtml = render(createElement(SelfUpdateProgressPanel, { status: undefined, client }), 'zh-CN');
    expect(zhHtml).toContain('data-update-phase="reconnecting"');
    expect(zhHtml).toContain('正在重启服务并重新连接…');
    expect(zhHtml).toContain('data-testid="self-update-reconnecting-hint"');
    expect(zhHtml).toContain('data-testid="self-update-log-toggle"');

    const enHtml = render(createElement(SelfUpdateProgressPanel, { status: undefined, client }), 'en-US');
    expect(enHtml).toContain('Restarting service &amp; reconnecting…');
    expect(enHtml).toContain('data-testid="self-update-reconnecting-hint"');
    expect(CJK_RE.test(enHtml)).toBe(false);
  });

  it('hides log toggle when server omits logTail (shared-session guest) and shows real error panel on failure', () => {
    const guestStatus: SelfUpdateStatus = {
      ...currentStatus,
      updating: true,
      progress: {
        phase: 'verifying',
        targetVersion: '0.4.62',
        startedAt: Date.now() - 30_000,
        updatedAt: Date.now(),
        alive: true
      }
    };
    const guestHtml = render(createElement(SelfUpdateProgressPanel, { status: guestStatus, client: { starting: false } }), 'zh-CN');
    expect(guestHtml).toContain('正在校验安装结果…');
    expect(guestHtml).not.toContain('data-testid="self-update-log-toggle"');

    // 真实失败时展示失败面板与可展开排查日志
    setSelfUpdateFailure({
      message: '没有 npm 全局目录的写权限',
      failedAt: Date.now(),
      logTail: ['npm error code EACCES']
    });
    const failedHtml = render(
      createElement(SelfUpdateNotice, { enabled: true }),
      'zh-CN'
    );
    expect(failedHtml).toContain('data-testid="self-update-error-panel"');
    expect(failedHtml).toContain('没有 npm 全局目录的写权限');
    expect(failedHtml).toContain('data-testid="self-update-log-toggle"');
  });

  it('displays live stage and elapsed time in sidebar SettingsMenu pill and embeds progress panel in QuickUpdateConfirmDialog', () => {
    const startedAt = Date.now() - 85_000;
    currentStatus = {
      ...currentStatus,
      updating: true,
      progress: {
        phase: 'installing',
        targetVersion: '0.4.62',
        startedAt,
        updatedAt: Date.now(),
        alive: true,
        logTail: ['[update] Installing...']
      }
    };
    setSelfUpdateWatch({
      fromVersion: '0.4.61',
      targetVersion: '0.4.62',
      startedAt,
      lastPhase: 'installing',
      lastLogTail: ['[update] Installing...']
    });

    const sidebarZh = render(createElement(SettingsMenu, {
      webDenied: false,
      onOpenSettings: () => undefined,
      onOpenLark: () => undefined,
      onShare: () => undefined
    }), 'zh-CN');
    expect(sidebarZh).toContain('正在安装…');
    expect(sidebarZh).toContain('data-testid="settings-update-elapsed"');
    expect(sidebarZh).toContain('01:25');

    const sidebarEn = render(createElement(SettingsMenu, {
      webDenied: false,
      onOpenSettings: () => undefined,
      onOpenLark: () => undefined,
      onShare: () => undefined
    }), 'en-US');
    expect(sidebarEn).toContain('Installing…');
    expect(sidebarEn).toContain('01:25');
    expect(CJK_RE.test(sidebarEn)).toBe(false);

    const modalZh = render(createElement(QuickUpdateConfirmDialog, {
      open: true,
      onClose: () => undefined,
      serverStatus: currentStatus
    }), 'zh-CN');
    expect(modalZh).toContain('data-testid="self-update-progress-panel"');
    expect(modalZh).toContain('01:25');
    expect(modalZh).toContain('查看更新日志');

    const modalEn = render(createElement(QuickUpdateConfirmDialog, {
      open: true,
      onClose: () => undefined,
      serverStatus: currentStatus
    }), 'en-US');
    expect(modalEn).toContain('data-testid="self-update-progress-panel"');
    expect(modalEn).toContain('View update log');
    expect(CJK_RE.test(modalEn)).toBe(false);
  });
});
