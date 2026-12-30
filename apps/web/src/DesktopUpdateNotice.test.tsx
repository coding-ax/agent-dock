import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesktopUpdateState } from './desktop-update';

let mockedState: DesktopUpdateState | undefined;
let mockedInstalling = false;

vi.mock('react-dom', async importOriginal => ({
  ...(await importOriginal<typeof import('react-dom')>()),
  createPortal: (node: unknown) => node
}));

vi.mock('./Toast', () => ({
  useToast: () => ({ toast: null, show: vi.fn() })
}));

vi.mock('./desktop-update', async importOriginal => ({
  ...(await importOriginal<typeof import('./desktop-update')>()),
  useDesktopUpdate: () => ({
    api: {
      getState: vi.fn(),
      check: vi.fn(),
      download: vi.fn(),
      install: vi.fn(),
      openReleasePage: vi.fn(),
      subscribe: vi.fn(() => 1),
      unsubscribe: vi.fn()
    },
    state: mockedState,
    installing: mockedInstalling,
    check: vi.fn(async () => mockedState),
    download: vi.fn(async () => mockedState),
    install: vi.fn(async () => mockedState),
    openReleasePage: vi.fn(async () => 'https://github.com/coding-ax/agent-dock/releases/tag/v0.4.48')
  })
}));

import { DesktopUpdateNotice } from './DesktopUpdateNotice';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider, resetLocaleForTest } from './i18n';

const CJK_RE = /[\u4e00-\u9fff]/;

function renderNotice(locale: 'zh-CN' | 'en-US' = 'zh-CN') {
  vi.stubGlobal('document', { body: {}, documentElement: { lang: locale } });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        I18nProvider,
        { locale },
        createElement(TooltipProvider, null, createElement(DesktopUpdateNotice))
      )
    )
  );
}

afterEach(() => {
  mockedState = undefined;
  mockedInstalling = false;
  vi.unstubAllGlobals();
  resetLocaleForTest('system', 'zh-CN');
});

describe('DesktopUpdateNotice', () => {
  it('shows manual download entry instead of in-app download on macOS ad-hoc builds (zh-CN & CJK-free en-US)', () => {
    mockedState = {
      phase: 'available',
      currentVersion: '0.4.47',
      latestVersion: '0.4.48',
      manualInstallOnly: true,
      manualInstallReason: 'macos-adhoc-signature',
      releaseUrl: 'https://github.com/coding-ax/agent-dock/releases/tag/v0.4.48'
    };

    const zhHtml = renderNotice('zh-CN');
    expect(zhHtml).toContain('data-testid="desktop-update-manual-download-btn"');
    expect(zhHtml).toContain('前往下载');
    expect(zhHtml).not.toContain('data-testid="desktop-update-download-btn"');
    expect(zhHtml).not.toContain('下载并升级');

    const enHtml = renderNotice('en-US');
    expect(enHtml).toContain('data-testid="desktop-update-manual-download-btn"');
    expect(enHtml).toContain('Download');
    expect(enHtml).not.toContain('Download &amp; Update');
    expect(CJK_RE.test(enHtml), `DesktopUpdateNotice en-US leaked CJK: ${enHtml}`).toBe(false);
  });

  it('keeps in-app download & install actions for signed builds', () => {
    mockedState = {
      phase: 'available',
      currentVersion: '0.4.47',
      latestVersion: '0.4.48',
      manualInstallOnly: false
    };
    expect(renderNotice('zh-CN')).toContain('data-testid="desktop-update-download-btn"');

    mockedState = {
      phase: 'downloaded',
      currentVersion: '0.4.47',
      latestVersion: '0.4.48',
      manualInstallOnly: false
    };
    const downloadedZh = renderNotice('zh-CN');
    expect(downloadedZh).toContain('data-testid="desktop-update-install-btn"');
    expect(downloadedZh).toContain('重启并安装');
  });

  it('formats signature validation errors cleanly with manual download button and hides raw ShipIt paths', () => {
    mockedState = {
      phase: 'error',
      currentVersion: '0.4.47',
      latestVersion: '0.4.48',
      error: 'Code signature at URL file:///Users/me/Library/Caches/com.agentdock.desktop.ShipIt/update.xyz/AgentDock.app/ did not pass validation: 代码未能满足指定的代码要求',
      errorCode: 'signature_validation',
      manualInstallOnly: true
    };

    const zhHtml = renderNotice('zh-CN');
    expect(zhHtml).toContain('data-testid="desktop-update-error-text"');
    expect(zhHtml).toContain('data-testid="desktop-update-error-download-btn"');
    expect(zhHtml).toContain('前往下载');
    expect(zhHtml).not.toContain('ShipIt');
    expect(zhHtml).not.toContain('file://');
    expect(zhHtml).not.toContain('role="alertdialog"');

    const enHtml = renderNotice('en-US');
    expect(enHtml).toContain('data-testid="desktop-update-error-download-btn"');
    expect(enHtml).not.toContain('ShipIt');
    expect(enHtml).not.toContain('file://');
    expect(CJK_RE.test(enHtml), `DesktopUpdateNotice error en-US leaked CJK: ${enHtml}`).toBe(false);
  });

  it('shows retry button for transient network errors without leaking raw IPC errors', () => {
    mockedState = {
      phase: 'error',
      currentVersion: '0.4.47',
      error: 'net::ERR_CONNECTION_TIMED_OUT',
      errorCode: 'network'
    };

    const zhHtml = renderNotice('zh-CN');
    expect(zhHtml).toContain('data-testid="desktop-update-retry-btn"');
    expect(zhHtml).toContain('重试');

    const enHtml = renderNotice('en-US');
    expect(enHtml).toContain('data-testid="desktop-update-retry-btn"');
    expect(enHtml).toContain('Retry');
    expect(CJK_RE.test(enHtml), `DesktopUpdateNotice network error en-US leaked CJK: ${enHtml}`).toBe(false);
  });
});
