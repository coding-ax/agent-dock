'use strict';

/**
 * Desktop auto-update state machine.
 *
 * electron-updater (Squirrel.Mac on macOS, NSIS on Windows) performs the actual
 * check / download / install. This module owns the state the renderer renders,
 * broadcasts every transition over IPC, and guards the actions: download only
 * after a check found an update, install only after the download finished.
 *
 * The updater is injected instead of required here so the shell and vitest can
 * drive the same transitions without Electron.
 */

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const FIRST_CHECK_DELAY_MS = 20_000;
const CHECK_INTERVAL_MS = 4 * 60 * 60_000;
const RELEASES_BASE_URL = 'https://github.com/coding-ax/agent-dock/releases';

const stripIpcPrefix = raw => {
  let text = String(raw ?? '').trim();
  while (true) {
    const next = text
      .replace(/^Error invoking remote method '[^']+':\s*/i, '')
      .replace(/^Error:\s*/i, '')
      .trim();
    if (next === text) return text;
    text = next;
  }
};

const messageOf = error => {
  const raw = error instanceof Error ? error.message : String(error ?? '未知错误');
  return stripIpcPrefix(raw) || '未知错误';
};

function buildReleaseUrl(version, baseUrl = RELEASES_BASE_URL) {
  const root = String(baseUrl || RELEASES_BASE_URL).replace(/\/+$/, '');
  const clean = typeof version === 'string' ? version.trim().replace(/^v/i, '') : '';
  return clean ? `${root}/tag/v${encodeURIComponent(clean)}` : `${root}/latest`;
}

/**
 * Resolve the enclosing `.app` bundle directory from `process.execPath` on macOS
 * (e.g. `/Applications/AgentDock.app/Contents/MacOS/AgentDock` → `/Applications/AgentDock.app`).
 */
function resolveMacAppBundlePath(execPath) {
  if (!execPath || typeof execPath !== 'string') return undefined;
  let current = path.resolve(execPath);
  while (true) {
    if (current.toLowerCase().endsWith('.app')) return current;
    const parent = path.dirname(current);
    if (parent === current) return execPath;
    current = parent;
  }
}

function parseCodesignOutput(result) {
  const text = `${result?.stdout ?? ''}\n${result?.stderr ?? ''}`;
  if (/(?:^|\n)Signature=adhoc(?:\r?\n|$)/i.test(text) || /flags=0x[0-9a-f]+\(adhoc\)/i.test(text)) {
    return { mode: 'ad-hoc' };
  }
  if (/code object is not signed at all/i.test(text)) {
    return { mode: 'unsigned' };
  }
  const authorityMatch = /(?:^|\n)Authority=([^\r\n]+)/.exec(text);
  if (authorityMatch?.[1]?.trim()) {
    return { mode: 'certificate', authority: authorityMatch[1].trim() };
  }
  return { mode: 'unknown' };
}

/**
 * Detect whether a packaged macOS `.app` bundle uses an ad-hoc (or missing)
 * code signature. Squirrel.Mac validates updates against the running app's
 * designated requirement; ad-hoc signatures pin that requirement to a single
 * build's cdhash so in-app upgrades across versions always fail.
 *
 * Dev builds (`isPackaged === false`) and Windows NSIS builds are left on the
 * normal in-app path unless explicitly overridden via
 * `AGENTDOCK_DESKTOP_UPDATE_SIGNING_MODE`.
 */
function inspectMacSigning(options = {}) {
  const {
    platform = process.platform,
    isPackaged = false,
    execPath = process.execPath,
    env = process.env,
    spawnSyncImpl = spawnSync
  } = options;

  const override = typeof env?.AGENTDOCK_DESKTOP_UPDATE_SIGNING_MODE === 'string'
    ? env.AGENTDOCK_DESKTOP_UPDATE_SIGNING_MODE.trim().toLowerCase()
    : '';
  if (override === 'ad-hoc' || override === 'adhoc' || override === 'unsigned') {
    return {
      mode: override === 'unsigned' ? 'unsigned' : 'ad-hoc',
      manualInstallOnly: true,
      manualInstallReason: 'macos-adhoc-signature'
    };
  }
  if (override === 'certificate' || override === 'signed') {
    return { mode: 'certificate', manualInstallOnly: false };
  }

  if (platform !== 'darwin' || !isPackaged) {
    return { mode: 'not-applicable', manualInstallOnly: false };
  }

  const bundlePath = resolveMacAppBundlePath(execPath);
  if (!bundlePath) {
    return { mode: 'unknown', manualInstallOnly: false };
  }

  try {
    const result = spawnSyncImpl('/usr/bin/codesign', ['-dv', '--verbose=4', bundlePath], {
      encoding: 'utf8',
      timeout: 5_000
    });
    const parsed = parseCodesignOutput(result);
    if (parsed.mode === 'ad-hoc' || parsed.mode === 'unsigned') {
      return {
        ...parsed,
        bundlePath,
        manualInstallOnly: true,
        manualInstallReason: 'macos-adhoc-signature'
      };
    }
    return {
      ...parsed,
      bundlePath,
      manualInstallOnly: false
    };
  } catch {
    return { mode: 'unknown', bundlePath, manualInstallOnly: false };
  }
}

function classifyUpdateError(error, fallbackCode = 'unknown') {
  const text = messageOf(error);
  if (
    /code signature/i.test(text)
    || /did not pass validation/i.test(text)
    || /代码未能满足指定的代码要求/.test(text)
    || /failed to satisfy specified code requirement/i.test(text)
    || /designated requirement/i.test(text)
    || /ERR_UPDATER_INVALID_SIGNATURE/i.test(text)
  ) {
    return 'signature_validation';
  }
  if (/更新包尚未下载完成/.test(text) || /not downloaded/i.test(text)) {
    return 'not_downloaded';
  }
  if (/不支持应用内更新/.test(text) || /unsupported/i.test(text)) {
    return 'unsupported';
  }
  if (
    /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ERR_INTERNET_DISCONNECTED|ERR_NETWORK|ERR_TIMED_OUT|socket hang up|network error|net::ERR_/i.test(text)
  ) {
    return 'network';
  }
  return fallbackCode;
}

const notesText = notes => {
  if (!notes) return undefined;
  const text = Array.isArray(notes)
    ? notes.map(item => (item && typeof item.note === 'string' ? item.note : '')).join('\n')
    : String(notes);
  const trimmed = text.trim();
  return trimmed ? trimmed.slice(0, 4_000) : undefined;
};

function createUpdaterController(options) {
  const {
    app,
    updater,
    platform = process.platform,
    manualInstallOnly = false,
    manualInstallReason,
    releaseBaseUrl = RELEASES_BASE_URL,
    log = () => {},
    emit = () => {},
    beforeInstall = async () => {},
    onInstallError = () => {},
    firstCheckDelayMs = FIRST_CHECK_DELAY_MS,
    checkIntervalMs = CHECK_INTERVAL_MS,
    autoDownloadOnAvailable = false
  } = options;

  const state = {
    phase: updater ? 'idle' : 'unsupported',
    currentVersion: app.getVersion(),
    manualInstallOnly: Boolean(manualInstallOnly),
    ...(manualInstallOnly && manualInstallReason ? { manualInstallReason } : {}),
    releaseUrl: buildReleaseUrl(undefined, releaseBaseUrl),
    percent: 0,
    transferred: 0,
    total: 0,
    bytesPerSecond: 0,
    ...(updater ? {} : { error: '当前构建不支持应用内更新', errorCode: 'unsupported' })
  };
  let checkPromise = null;
  let downloadPromise = null;
  let installPromise = null;
  let firstTimer;
  let intervalTimer;

  const snapshot = () => ({
    ...state,
    releaseUrl: buildReleaseUrl(state.latestVersion, releaseBaseUrl)
  });
  const publish = patch => {
    Object.assign(state, patch);
    state.releaseUrl = buildReleaseUrl(state.latestVersion, releaseBaseUrl);
    const progress = state.phase === 'downloading' ? ` ${Math.round(state.percent)}%` : '';
    log(`[update] ${state.phase}${state.latestVersion ? ` target=${state.latestVersion}` : ''}${state.manualInstallOnly ? ' manualOnly=1' : ''}${progress}${state.error ? ` error=${state.error}` : ''}`);
    try {
      emit(snapshot());
    } catch (error) {
      log(`[update] emit failed: ${messageOf(error)}`);
    }
  };
  const fail = (error, fallbackCode = 'unknown') => {
    const rawError = messageOf(error);
    const errorCode = classifyUpdateError(error, fallbackCode);
    const macSignatureMismatch = errorCode === 'signature_validation' && platform === 'darwin';
    publish({
      phase: 'error',
      error: rawError,
      errorCode,
      ...(macSignatureMismatch
        ? { manualInstallOnly: true, manualInstallReason: 'macos-adhoc-signature' }
        : {}),
      percent: 0,
      transferred: 0,
      total: 0,
      bytesPerSecond: 0
    });
  };

  if (updater) {
    // The shell drives both steps: opening the sidebar must not silently
    // download tens of MB, and quitting the app must not install an update the
    // user has not confirmed.
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;

    updater.on('checking-for-update', () => publish({ phase: 'checking', error: undefined, errorCode: undefined }));
    updater.on('update-available', info => {
      publish({
        phase: 'available',
        latestVersion: info?.version,
        releaseNotes: notesText(info?.releaseNotes),
        percent: 0,
        transferred: 0,
        total: 0,
        bytesPerSecond: 0,
        error: undefined,
        errorCode: undefined,
        checkedAt: Date.now()
      });
      if (autoDownloadOnAvailable && !state.manualInstallOnly) void download();
    });
    updater.on('update-not-available', () => {
      publish({
        phase: 'idle',
        latestVersion: undefined,
        releaseNotes: undefined,
        percent: 0,
        transferred: 0,
        total: 0,
        bytesPerSecond: 0,
        error: undefined,
        errorCode: undefined,
        checkedAt: Date.now()
      });
    });
    updater.on('download-progress', progress => {
      publish({
        phase: 'downloading',
        percent: Math.max(0, Math.min(100, Number(progress?.percent) || 0)),
        transferred: progress?.transferred ?? 0,
        total: progress?.total ?? 0,
        bytesPerSecond: progress?.bytesPerSecond ?? 0
      });
    });
    updater.on('update-downloaded', info => {
      publish({
        phase: 'downloaded',
        latestVersion: info?.version ?? state.latestVersion,
        percent: 100,
        bytesPerSecond: 0,
        error: undefined,
        errorCode: undefined
      });
    });
    updater.on('error', error => {
      // Squirrel.Mac validates signatures asynchronously after quitAndInstall()
      // has already returned. Reset install state and notify main so the shell
      // can recover the bundled daemon instead of leaving it stopped.
      const wasInstalling = state.phase === 'installing' || installPromise !== null;
      installPromise = null;
      if (wasInstalling) {
        try {
          onInstallError(error);
        } catch (callbackError) {
          log(`[update] onInstallError failed: ${messageOf(callbackError)}`);
        }
      }
      fail(error, wasInstalling ? 'install_failed' : 'unknown');
    });
  }

  async function check() {
    if (!updater) return snapshot();
    if (checkPromise) return checkPromise;
    if (!['idle', 'available', 'error', 'checking'].includes(state.phase)) return snapshot();
    publish({ phase: 'checking', error: undefined, errorCode: undefined });
    checkPromise = (async () => {
      try {
        await updater.checkForUpdates();
        // The events above normally settle the phase; only fall back when the
        // updater resolved without emitting either outcome.
        if (state.phase === 'checking') publish({ phase: 'idle', checkedAt: Date.now() });
      } catch (error) {
        fail(error);
      } finally {
        checkPromise = null;
      }
      return snapshot();
    })();
    return checkPromise;
  }

  async function download() {
    if (!updater) return snapshot();
    if (state.manualInstallOnly) {
      log(`[update] skipping in-app download (${state.manualInstallReason ?? 'manual-only'})`);
      return snapshot();
    }
    if (downloadPromise) return downloadPromise;
    if (state.phase !== 'available') return snapshot();
    publish({ phase: 'downloading', percent: 0, transferred: 0, total: 0, bytesPerSecond: 0, error: undefined, errorCode: undefined });
    downloadPromise = (async () => {
      try {
        await updater.downloadUpdate();
        if (state.phase === 'downloading') publish({ phase: 'downloaded', percent: 100, bytesPerSecond: 0 });
      } catch (error) {
        fail(error);
      } finally {
        downloadPromise = null;
      }
      return snapshot();
    })();
    return downloadPromise;
  }

  async function install() {
    if (!updater) throw new Error('当前构建不支持应用内更新');
    if (installPromise) return installPromise;
    if (state.phase === 'installing') return snapshot();
    if (state.manualInstallOnly) {
      log(`[update] skipping in-app install (${state.manualInstallReason ?? 'manual-only'})`);
      return snapshot();
    }
    // If an earlier install attempt already transitioned to error (e.g., async
    // Squirrel.Mac validation failure), return the authoritative error snapshot
    // rather than rejecting with a misleading "更新包尚未下载完成" IPC error.
    if (state.phase === 'error') return snapshot();
    if (state.phase !== 'downloaded') throw new Error('更新包尚未下载完成');
    publish({ phase: 'installing', error: undefined, errorCode: undefined });
    installPromise = (async () => {
      try {
        // Stop the bundled daemon and every agent process first: the updater
        // replaces the app bundle and restarts the shell, and a child holding
        // the loopback port would otherwise keep running against stale code.
        await beforeInstall();
        updater.quitAndInstall(false, true);
      } catch (error) {
        installPromise = null;
        onInstallError(error);
        fail(error, 'install_failed');
        throw error;
      }
      return snapshot();
    })();
    return installPromise;
  }

  function start() {
    if (!updater) return;
    firstTimer = setTimeout(() => { void check(); }, firstCheckDelayMs);
    intervalTimer = setInterval(() => { void check(); }, checkIntervalMs);
    firstTimer.unref?.();
    intervalTimer.unref?.();
  }

  function stop() {
    if (firstTimer) clearTimeout(firstTimer);
    if (intervalTimer) clearInterval(intervalTimer);
    firstTimer = undefined;
    intervalTimer = undefined;
  }

  return { snapshot, check, download, install, start, stop };
}

module.exports = {
  createUpdaterController,
  buildReleaseUrl,
  resolveMacAppBundlePath,
  parseCodesignOutput,
  inspectMacSigning,
  classifyUpdateError,
  RELEASES_BASE_URL,
  FIRST_CHECK_DELAY_MS,
  CHECK_INTERVAL_MS
};
