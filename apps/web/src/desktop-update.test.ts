import { describe, expect, it, vi } from 'vitest';
import {
  buildDesktopReleaseUrl,
  classifyDesktopUpdateErrorCode,
  downloadPercent,
  formatBytes,
  formatDesktopUpdateError,
  formatSpeed,
  formatTransferred,
  isDesktopManualInstallOnly,
  isDesktopUpdatePhase,
  isDesktopUpdatingPhase,
  openDesktopReleasePage,
  resolveDesktopUpdateBadge,
  shouldKeepDesktopInstallConfirmOpen,
  stripElectronIpcErrorPrefix,
  type DesktopUpdateState
} from './desktop-update';

const CJK_RE = /[\u4e00-\u9fff]/;
const state = (patch: Partial<DesktopUpdateState>): DesktopUpdateState => ({ phase: 'idle', currentVersion: '0.2.1', ...patch });

describe('desktop update helpers', () => {
  it('formats byte counts and speeds for the progress row', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(1.5 * 1024 * 1024)).toBe('1.5 MB');
    expect(formatBytes(120 * 1024)).toBe('120 KB');
    expect(formatSpeed(2 * 1024 * 1024)).toBe('2.0 MB/s');
    expect(formatSpeed(0)).toBe('');
  });

  it('prints transferred / total only when the size is known', () => {
    expect(formatTransferred(state({ transferred: 1024, total: 4096 }))).toBe('1.0 KB / 4.0 KB');
    expect(formatTransferred(state({ transferred: 1024 }))).toBe('');
  });

  it('clamps progress percentages', () => {
    expect(downloadPercent(state({ percent: 42.4 }))).toBe(42.4);
    expect(downloadPercent(state({ percent: -1 }))).toBe(0);
    expect(downloadPercent(state({ percent: 140 }))).toBe(100);
    expect(downloadPercent(state({ percent: Number.NaN }))).toBe(0);
  });

  it('marks the phases that should badge the settings entry', () => {
    expect(isDesktopUpdatePhase(state({ phase: 'available' }))).toBe(true);
    expect(isDesktopUpdatePhase(state({ phase: 'downloading' }))).toBe(true);
    expect(isDesktopUpdatePhase(state({ phase: 'downloaded' }))).toBe(true);
    expect(isDesktopUpdatePhase(state({ phase: 'installing' }))).toBe(true);
    expect(isDesktopUpdatePhase(state({ phase: 'idle' }))).toBe(false);
    expect(isDesktopUpdatePhase(state({ phase: 'checking' }))).toBe(false);
    expect(isDesktopUpdatePhase(undefined)).toBe(false);
  });

  it('distinguishes updating phases from available phases for the outer badge', () => {
    expect(isDesktopUpdatingPhase(state({ phase: 'downloading' }))).toBe(true);
    expect(isDesktopUpdatingPhase(state({ phase: 'installing' }))).toBe(true);
    expect(isDesktopUpdatingPhase(state({ phase: 'available' }))).toBe(false);
    expect(isDesktopUpdatingPhase(state({ phase: 'downloaded' }))).toBe(false);

    expect(resolveDesktopUpdateBadge(state({ phase: 'available' }))).toBe('available');
    expect(resolveDesktopUpdateBadge(state({ phase: 'downloaded' }))).toBe('available');
    expect(resolveDesktopUpdateBadge(state({ phase: 'downloading' }))).toBe('updating');
    expect(resolveDesktopUpdateBadge(state({ phase: 'installing' }))).toBe('updating');
    expect(resolveDesktopUpdateBadge(state({ phase: 'downloaded' }), true)).toBe('updating');
    expect(resolveDesktopUpdateBadge(state({ phase: 'idle' }))).toBe('none');
    expect(resolveDesktopUpdateBadge(state({ phase: 'error' }))).toBe('none');
    expect(resolveDesktopUpdateBadge(undefined)).toBe('none');
  });

  it('strips Electron IPC prefixes and formats signature/not-downloaded errors in plain zh-CN and CJK-free en-US', () => {
    const rawIpc = "Error invoking remote method 'agentdock:desktop-update:install': Error: 更新包尚未下载完成";
    expect(stripElectronIpcErrorPrefix(rawIpc)).toBe('更新包尚未下载完成');
    expect(classifyDesktopUpdateErrorCode(rawIpc)).toBe('not_downloaded');

    const zhNotDownloaded = formatDesktopUpdateError({ error: rawIpc }, 'zh-CN');
    expect(zhNotDownloaded.code).toBe('not_downloaded');
    expect(zhNotDownloaded.message).not.toContain('Error invoking remote method');
    expect(zhNotDownloaded.suggestManualDownload).toBe(false);

    const enNotDownloaded = formatDesktopUpdateError({ error: rawIpc }, 'en-US');
    expect(enNotDownloaded.code).toBe('not_downloaded');
    expect(enNotDownloaded.message).not.toContain('Error invoking remote method');
    expect(CJK_RE.test(enNotDownloaded.message)).toBe(false);

    const rawSig = 'Code signature at URL file:///Users/alice/Library/Caches/com.agentdock.desktop.ShipIt/update.abc/AgentDock.app/ did not pass validation: 代码未能满足指定的代码要求';
    const zhSig = formatDesktopUpdateError({ error: rawSig }, 'zh-CN');
    expect(zhSig.code).toBe('signature_validation');
    expect(zhSig.suggestManualDownload).toBe(true);
    expect(zhSig.message).not.toContain('ShipIt');
    expect(zhSig.message).not.toContain('file://');

    const enSig = formatDesktopUpdateError({ error: rawSig }, 'en-US');
    expect(enSig.code).toBe('signature_validation');
    expect(enSig.suggestManualDownload).toBe(true);
    expect(enSig.message).not.toContain('ShipIt');
    expect(CJK_RE.test(enSig.message)).toBe(false);

    // Unknown error containing stray Chinese must not leak CJK in en-US
    const enUnknown = formatDesktopUpdateError({ error: '未知本地异常' }, 'en-US');
    expect(CJK_RE.test(enUnknown.message)).toBe(false);
  });

  it('identifies manual-install-only states and converges confirm dialog open eligibility', () => {
    expect(isDesktopManualInstallOnly(state({ phase: 'available', manualInstallOnly: true }))).toBe(true);
    expect(isDesktopManualInstallOnly(state({ phase: 'error', errorCode: 'signature_validation' }))).toBe(true);
    expect(isDesktopManualInstallOnly(state({
      phase: 'error',
      error: 'Code signature at URL file:///tmp/AgentDock.app did not pass validation'
    }))).toBe(true);
    expect(isDesktopManualInstallOnly(state({ phase: 'available', manualInstallOnly: false }))).toBe(false);

    expect(shouldKeepDesktopInstallConfirmOpen(state({ phase: 'downloaded' }))).toBe(true);
    expect(shouldKeepDesktopInstallConfirmOpen(state({ phase: 'installing' }))).toBe(true);
    expect(shouldKeepDesktopInstallConfirmOpen(state({ phase: 'error' }))).toBe(false);
    expect(shouldKeepDesktopInstallConfirmOpen(state({ phase: 'idle' }))).toBe(false);
    expect(shouldKeepDesktopInstallConfirmOpen(state({ phase: 'available' }))).toBe(false);
    expect(shouldKeepDesktopInstallConfirmOpen(state({ phase: 'downloaded', manualInstallOnly: true }))).toBe(false);
  });

  it('builds GitHub release URLs and invokes preload openReleasePage or window.open fallback', async () => {
    expect(buildDesktopReleaseUrl('0.4.48')).toBe('https://github.com/coding-ax/agent-dock/releases/tag/v0.4.48');
    expect(buildDesktopReleaseUrl('v0.4.48')).toBe('https://github.com/coding-ax/agent-dock/releases/tag/v0.4.48');
    expect(buildDesktopReleaseUrl(undefined)).toBe('https://github.com/coding-ax/agent-dock/releases/latest');
    expect(buildDesktopReleaseUrl('0.4.48', 'https://evil.example.com/phish')).toBe('https://github.com/coding-ax/agent-dock/releases/tag/v0.4.48');

    const openReleasePage = vi.fn(async () => ({ opened: true, url: 'https://github.com/coding-ax/agent-dock/releases/tag/v0.4.48' }));
    const openedViaIpc = await openDesktopReleasePage({ openReleasePage }, { latestVersion: '0.4.48' });
    expect(openReleasePage).toHaveBeenCalledWith('0.4.48');
    expect(openedViaIpc).toBe('https://github.com/coding-ax/agent-dock/releases/tag/v0.4.48');

    const openSpy = vi.fn();
    vi.stubGlobal('window', { open: openSpy });
    try {
      const openedViaWindow = await openDesktopReleasePage(undefined, { latestVersion: '0.4.48' });
      expect(openedViaWindow).toBe('https://github.com/coding-ax/agent-dock/releases/tag/v0.4.48');
      expect(openSpy).toHaveBeenCalledWith('https://github.com/coding-ax/agent-dock/releases/tag/v0.4.48', '_blank', 'noopener,noreferrer');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
