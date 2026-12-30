import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SelfUpdateStatus } from './api';
import type { DesktopUpdateState } from './desktop-update';

vi.mock('react-dom', async importOriginal => ({
  ...(await importOriginal<typeof import('react-dom')>()),
  createPortal: (node: unknown) => node
}));

vi.mock('./useModalFocusTrap', () => ({
  useModalFocusTrap: () => undefined
}));

import { I18nProvider, resetLocaleForTest } from './i18n';
import { resetSelfUpdateClientState, setSelfUpdateWatch } from './self-update-progress';
import { buildManualUpdateCommand, QuickUpdateConfirmDialog, resolveQuickUpdateDesktopAction } from './UpdateConfirmDialog';

const CJK_RE = /[\u4e00-\u9fff]/;

function renderModal(
  props: Parameters<typeof QuickUpdateConfirmDialog>[0],
  locale: 'zh-CN' | 'en-US' = 'zh-CN',
  recoveryMode?: 'auto' | 'confirm' | 'off'
) {
  vi.stubGlobal('document', { body: {}, documentElement: { lang: locale } });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (recoveryMode) {
    qc.setQueryData(['task-recovery-config'], {
      config: { mode: recoveryMode, windowMinutes: 15, maxAutoAttempts: 1, staggerSeconds: 3 }
    });
  }
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        I18nProvider,
        { locale },
        createElement(QuickUpdateConfirmDialog, props)
      )
    )
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetSelfUpdateClientState();
  resetLocaleForTest('system', 'zh-CN');
});

const serverAvailable: SelfUpdateStatus = {
  currentVersion: '0.4.47',
  distTag: 'latest',
  latestVersion: '0.4.48',
  updateAvailable: true,
  canUpdate: true,
  updating: false,
  runtime: 'daemon'
};

describe('QuickUpdateConfirmDialog', () => {
  it('renders current -> target versions and update confirmation actions in zh-CN and CJK-free en-US', () => {
    const zhHtml = renderModal({
      open: true,
      onClose: () => undefined,
      serverStatus: serverAvailable
    }, 'zh-CN');

    expect(zhHtml).toContain('data-testid="quick-update-confirm-dialog"');
    expect(zhHtml).toContain('role="alertdialog"');
    expect(zhHtml).toContain('更新到 v0.4.48？');
    expect(zhHtml).toContain('data-testid="quick-update-from-version"');
    expect(zhHtml).toContain('v0.4.47');
    expect(zhHtml).toContain('data-testid="quick-update-to-version"');
    expect(zhHtml).toContain('v0.4.48');
    expect(zhHtml).toContain('data-testid="quick-update-confirm-btn"');
    expect(zhHtml).toContain('确认更新');
    expect(zhHtml).toContain('暂不更新');

    const enHtml = renderModal({
      open: true,
      onClose: () => undefined,
      serverStatus: serverAvailable
    }, 'en-US');

    expect(enHtml).toContain('Update to v0.4.48?');
    expect(enHtml).toContain('v0.4.47');
    expect(enHtml).toContain('v0.4.48');
    expect(enHtml).toContain('Update Now');
    expect(enHtml).toContain('Later');
    expect(CJK_RE.test(enHtml), `en-US modal leaked CJK: ${enHtml}`).toBe(false);
  });

  it('shows copyable terminal command when canUpdate=false (foreground or unmanaged runtime)', () => {
    const foreground: SelfUpdateStatus = {
      ...serverAvailable,
      canUpdate: false,
      runtime: 'foreground',
      distTag: 'beta'
    };
    expect(buildManualUpdateCommand(foreground)).toBe('npm install -g @agent-dock/cli@beta');
    expect(buildManualUpdateCommand({ ...foreground, runtime: 'daemon' })).toBe(
      'npm install -g @agent-dock/cli@beta && agent-dock restart'
    );

    const zhHtml = renderModal({
      open: true,
      onClose: () => undefined,
      serverStatus: foreground
    }, 'zh-CN');
    expect(zhHtml).toContain('需要手动更新');
    expect(zhHtml).toContain('data-testid="quick-update-manual-command"');
    expect(zhHtml).toContain('npm install -g @agent-dock/cli@beta');
    expect(zhHtml).toContain('data-testid="quick-update-copy-manual"');
    expect(zhHtml).not.toContain('data-testid="quick-update-confirm-btn"');

    const enHtml = renderModal({
      open: true,
      onClose: () => undefined,
      serverStatus: foreground
    }, 'en-US');
    expect(enHtml).toContain('Manual Update Required');
    expect(CJK_RE.test(enHtml)).toBe(false);
  });

  it('shows updating progress status card without duplicate confirm button while updating', () => {
    setSelfUpdateWatch({ fromVersion: '0.4.47', targetVersion: '0.4.48', startedAt: Date.now() });
    const zhHtml = renderModal({
      open: true,
      onClose: () => undefined,
      serverStatus: { ...serverAvailable, updating: true }
    }, 'zh-CN');

    expect(zhHtml).toContain('正在更新 AgentDock');
    expect(zhHtml).toContain('data-testid="quick-update-close-btn"');
    expect(zhHtml).not.toContain('data-testid="quick-update-confirm-btn"');

    const enHtml = renderModal({
      open: true,
      onClose: () => undefined,
      serverStatus: { ...serverAvailable, updating: true }
    }, 'en-US');
    expect(enHtml).toContain('Updating AgentDock');
    expect(CJK_RE.test(enHtml)).toBe(false);
  });

  it('supports Electron desktop available and downloaded update states with zero CJK in en-US', () => {
    const desktopAvailable: DesktopUpdateState = {
      phase: 'available',
      currentVersion: '0.4.47',
      latestVersion: '0.4.48'
    };
    const zhAvail = renderModal({
      open: true,
      onClose: () => undefined,
      desktop: {
        state: desktopAvailable,
        installing: false,
        download: vi.fn(async () => desktopAvailable),
        install: vi.fn(async () => desktopAvailable)
      }
    }, 'zh-CN');
    expect(zhAvail).toContain('下载更新');
    expect(zhAvail).toContain('v0.4.48');

    const desktopDownloaded: DesktopUpdateState = {
      phase: 'downloaded',
      currentVersion: '0.4.47',
      latestVersion: '0.4.48'
    };
    const enDownloaded = renderModal({
      open: true,
      onClose: () => undefined,
      desktop: {
        state: desktopDownloaded,
        installing: false,
        download: vi.fn(async () => desktopDownloaded),
        install: vi.fn(async () => desktopDownloaded)
      }
    }, 'en-US');
    expect(enDownloaded).toContain('Restart &amp; Install');
    expect(CJK_RE.test(enDownloaded)).toBe(false);
  });

  it('renders macOS ad-hoc manual download guidance without triggering in-app install', () => {
    const adHocAvailable: DesktopUpdateState = {
      phase: 'available',
      currentVersion: '0.4.47',
      latestVersion: '0.4.48',
      manualInstallOnly: true,
      manualInstallReason: 'macos-adhoc-signature',
      releaseUrl: 'https://github.com/coding-ax/agent-dock/releases/tag/v0.4.48'
    };

    const zhHtml = renderModal({
      open: true,
      onClose: () => undefined,
      desktop: {
        state: adHocAvailable,
        installing: false,
        download: vi.fn(async () => adHocAvailable),
        install: vi.fn(async () => adHocAvailable),
        openReleasePage: vi.fn(async () => adHocAvailable.releaseUrl)
      }
    }, 'zh-CN');

    expect(zhHtml).toContain('下载新版本 v0.4.48');
    expect(zhHtml).toContain('data-testid="quick-update-download-page-btn"');
    expect(zhHtml).toContain('前往下载');
    expect(zhHtml).not.toContain('ad-hoc');
    expect(zhHtml).not.toContain('Squirrel');
    expect(zhHtml).not.toContain('data-testid="quick-update-confirm-btn"');

    const enHtml = renderModal({
      open: true,
      onClose: () => undefined,
      desktop: {
        state: adHocAvailable,
        installing: false,
        download: vi.fn(async () => adHocAvailable),
        install: vi.fn(async () => adHocAvailable),
        openReleasePage: vi.fn(async () => adHocAvailable.releaseUrl)
      }
    }, 'en-US');

    expect(enHtml).toContain('Download v0.4.48');
    expect(enHtml).toContain('Open Download Page');
    expect(enHtml).not.toContain('ad-hoc');
    expect(enHtml).not.toContain('Squirrel');
    expect(CJK_RE.test(enHtml), `en-US manual download modal leaked CJK: ${enHtml}`).toBe(false);
  });

  it('converges to friendly error & manual download action after signature failure without leaking ShipIt/IPC errors', () => {
    const sigErrorState: DesktopUpdateState = {
      phase: 'error',
      currentVersion: '0.4.47',
      latestVersion: '0.4.48',
      error: 'Code signature at URL file:///Users/me/Library/Caches/com.agentdock.desktop.ShipIt/update.1234/AgentDock.app/ did not pass validation: 代码未能满足指定的代码要求',
      errorCode: 'signature_validation',
      manualInstallOnly: true,
      manualInstallReason: 'macos-adhoc-signature'
    };

    const zhHtml = renderModal({
      open: true,
      onClose: () => undefined,
      desktop: {
        state: sigErrorState,
        installing: false,
        check: vi.fn(async () => sigErrorState),
        download: vi.fn(async () => sigErrorState),
        install: vi.fn(async () => sigErrorState)
      }
    }, 'zh-CN');

    expect(zhHtml).toContain('更新未能完成');
    expect(zhHtml).toContain('data-testid="quick-update-error"');
    expect(zhHtml).toContain('data-testid="quick-update-download-page-btn"');
    expect(zhHtml).toContain('前往下载');
    expect(zhHtml).not.toContain('ShipIt');
    expect(zhHtml).not.toContain('file://');
    expect(zhHtml).not.toContain('Error invoking remote method');
    expect(zhHtml).not.toContain('重启并安装');

    const enHtml = renderModal({
      open: true,
      onClose: () => undefined,
      desktop: {
        state: sigErrorState,
        installing: false,
        check: vi.fn(async () => sigErrorState),
        download: vi.fn(async () => sigErrorState),
        install: vi.fn(async () => sigErrorState)
      }
    }, 'en-US');

    expect(enHtml).toContain('Update Failed');
    expect(enHtml).toContain('Open Download Page');
    expect(enHtml).not.toContain('ShipIt');
    expect(enHtml).not.toContain('Restart &amp; Install');
    expect(CJK_RE.test(enHtml), `en-US error modal leaked CJK: ${enHtml}`).toBe(false);
  });

  it('converges desktop action resolution so error/manual/idle states never re-invoke install()', () => {
    expect(resolveQuickUpdateDesktopAction({
      state: { phase: 'downloaded', currentVersion: '0.4.47', latestVersion: '0.4.48' }
    })).toBe('install');

    expect(resolveQuickUpdateDesktopAction({
      state: { phase: 'available', currentVersion: '0.4.47', latestVersion: '0.4.48', manualInstallOnly: true }
    })).toBe('open_release');

    expect(resolveQuickUpdateDesktopAction({
      state: { phase: 'error', currentVersion: '0.4.47', latestVersion: '0.4.48', errorCode: 'signature_validation' },
      suggestManualDownload: true,
      hasCheck: true
    })).toBe('open_release');

    expect(resolveQuickUpdateDesktopAction({
      state: { phase: 'error', currentVersion: '0.4.47', latestVersion: '0.4.48', errorCode: 'network' },
      suggestManualDownload: false,
      hasCheck: true
    })).toBe('check');

    expect(resolveQuickUpdateDesktopAction({
      state: { phase: 'installing', currentVersion: '0.4.47', latestVersion: '0.4.48' },
      installing: true
    })).toBe('busy');

    expect(resolveQuickUpdateDesktopAction({
      state: { phase: 'idle', currentVersion: '0.4.47' }
    })).toBe('close');
  });

  it('aligns restart copy with configured task recovery mode for service and desktop updates (zh-CN & en-US)', () => {
    const desktopDownloaded: DesktopUpdateState = {
      phase: 'downloaded',
      currentVersion: '0.4.47',
      latestVersion: '0.4.48'
    };
    const desktopProps = {
      open: true,
      onClose: () => undefined,
      desktop: {
        state: desktopDownloaded,
        installing: false,
        download: vi.fn(async () => desktopDownloaded),
        install: vi.fn(async () => desktopDownloaded)
      }
    };

    const serviceAutoZh = renderModal({ open: true, onClose: () => undefined, serverStatus: serverAvailable }, 'zh-CN', 'auto');
    expect(serviceAutoZh).toContain('短暂中断');
    expect(serviceAutoZh).toContain('符合条件的普通任务会自动继续');
    expect(serviceAutoZh).toContain('空闲时自动安装并重启');
    expect(serviceAutoZh).not.toContain('正在执行的任务会被中断');
    expect(serviceAutoZh).not.toContain('正在运行的任务会被中断');

    const serviceAutoEn = renderModal({ open: true, onClose: () => undefined, serverStatus: serverAvailable }, 'en-US', 'auto');
    expect(serviceAutoEn).toContain('pause briefly');
    expect(serviceAutoEn).toContain('eligible regular tasks auto-resume');
    expect(serviceAutoEn).not.toContain('will be interrupted');
    expect(CJK_RE.test(serviceAutoEn)).toBe(false);

    const serviceConfirmZh = renderModal({ open: true, onClose: () => undefined, serverStatus: serverAvailable }, 'zh-CN', 'confirm');
    expect(serviceConfirmZh).toContain('确认卡');
    expect(serviceConfirmZh).toContain('点击确认后再继续');

    const serviceConfirmEn = renderModal({ open: true, onClose: () => undefined, serverStatus: serverAvailable }, 'en-US', 'confirm');
    expect(serviceConfirmEn).toContain('Confirm Card');
    expect(serviceConfirmEn).toContain('confirmation card');
    expect(CJK_RE.test(serviceConfirmEn)).toBe(false);

    const serviceOffZh = renderModal({ open: true, onClose: () => undefined, serverStatus: serverAvailable }, 'zh-CN', 'off');
    expect(serviceOffZh).toContain('已关闭自动恢复');
    expect(serviceOffZh).toContain('不会自动继续');

    const serviceOffEn = renderModal({ open: true, onClose: () => undefined, serverStatus: serverAvailable }, 'en-US', 'off');
    expect(serviceOffEn).toContain('auto-recovery is turned off');
    expect(serviceOffEn).toContain('will not resume automatically');
    expect(CJK_RE.test(serviceOffEn)).toBe(false);

    const desktopAutoZh = renderModal(desktopProps, 'zh-CN', 'auto');
    expect(desktopAutoZh).toContain('短暂中断');
    expect(desktopAutoZh).toContain('符合条件的普通任务会自动继续');
    expect(desktopAutoZh).not.toContain('进行中的任务会被中断');

    const desktopConfirmEn = renderModal(desktopProps, 'en-US', 'confirm');
    expect(desktopConfirmEn).toContain('Confirm Card');
    expect(CJK_RE.test(desktopConfirmEn)).toBe(false);

    const desktopOffZh = renderModal(desktopProps, 'zh-CN', 'off');
    expect(desktopOffZh).toContain('已关闭自动恢复');
  });

  it('renders nothing when closed', () => {
    const html = renderModal({
      open: false,
      onClose: () => undefined,
      serverStatus: serverAvailable
    });
    expect(html).toBe('');
  });
});
