import { useEffect, useRef, useState } from 'react';
import { useInterval } from 'ahooks';
import { AlertTriangle, Check, ChevronDown, Clock, Copy, Terminal, X } from 'lucide-react';
import type { SelfUpdatePhase, SelfUpdateStatus } from './api';
import { Disclosure } from './Disclosure';
import { useBi } from './i18n';
import { Spinner } from './Loaders';
import {
  formatUpdateElapsed,
  resolveUpdateDisplayState,
  shortVersion,
  type SelfUpdateClientState
} from './self-update-progress';

export interface SelfUpdateProgressPanelProps {
  status?: SelfUpdateStatus;
  client: SelfUpdateClientState;
  compact?: boolean;
  onDismissFailure?: () => void;
}

const STAGE_ITEMS: ReadonlyArray<{
  phase: SelfUpdatePhase;
  zh: string;
  en: string;
}> = [
  { phase: 'resolving', zh: '检查版本', en: 'Check' },
  { phase: 'installing', zh: '下载安装', en: 'Install' },
  { phase: 'verifying', zh: '校验', en: 'Verify' },
  { phase: 'restarting', zh: '重启', en: 'Restart' }
];

function useStageHeading(
  L: (zh: string, en: string) => string,
  phase: SelfUpdatePhase | undefined,
  reconnecting: boolean
): string {
  if (reconnecting) {
    return L('正在重启服务并重新连接…', 'Restarting service & reconnecting…');
  }
  switch (phase) {
    case 'resolving':
      return L('正在确认版本信息…', 'Checking version…');
    case 'installing':
      return L('正在下载并安装新版本…', 'Downloading & installing…');
    case 'verifying':
      return L('正在校验安装结果…', 'Verifying installation…');
    case 'restarting':
      return L('正在重启服务…', 'Restarting service…');
    default:
      return L('正在升级，完成后自动刷新', 'Updating — page will reload automatically');
  }
}

function CollapsibleUpdateLog({
  lines,
  truncated,
  defaultOpen = false
}: {
  lines: string[];
  truncated: boolean;
  defaultOpen?: boolean;
}) {
  const L = useBi();
  const [open, setOpen] = useState(defaultOpen);
  const [copied, setCopied] = useState(false);
  const viewportRef = useRef<HTMLPreElement>(null);
  const pinnedBottomRef = useRef(true);

  useEffect(() => {
    if (!open || !pinnedBottomRef.current) return;
    const node = viewportRef.current;
    if (node) {
      node.scrollTop = node.scrollHeight;
    }
  }, [open, lines]);

  const handleScroll = () => {
    const node = viewportRef.current;
    if (!node) return;
    pinnedBottomRef.current = node.scrollHeight - node.scrollTop - node.clientHeight <= 24;
  };

  const handleCopy = async () => {
    if (!lines.length) return;
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_600);
    } catch {
      /* ignore clipboard denial */
    }
  };

  return (
    <div className="pt-1">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          data-testid="self-update-log-toggle"
          aria-expanded={open}
          onClick={() => setOpen(prev => !prev)}
          className="inline-flex h-7 items-center gap-1.5 rounded-md px-1.5 text-[11.5px] font-medium text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/50"
        >
          <Terminal size={12} className="shrink-0 text-zinc-400"/>
          <span>{open ? L('收起更新日志', 'Hide update log') : L('查看更新日志', 'View update log')}</span>
          {lines.length > 0 && (
            <span className="rounded bg-zinc-100 px-1 py-0.5 font-mono text-[10px] tabular-nums text-zinc-500">
              {lines.length}
            </span>
          )}
          <ChevronDown
            size={12}
            className={`shrink-0 text-zinc-400 transition-transform duration-200 ${open ? 'rotate-180' : ''}`}
          />
        </button>
        {open && lines.length > 0 && (
          <button
            type="button"
            data-testid="self-update-log-copy"
            onClick={() => void handleCopy()}
            className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
          >
            {copied ? <Check size={11} className="text-emerald-600 dark:text-emerald-300"/> : <Copy size={11}/>}
            <span>{copied ? L('已复制', 'Copied') : L('复制', 'Copy')}</span>
          </button>
        )}
      </div>
      <Disclosure open={open}>
        <div className="mt-1.5 rounded-lg border border-zinc-200/80 bg-[rgb(var(--code-bg))]">
          {truncated && lines.length > 0 && (
            <div className="border-b border-zinc-200/70 px-2.5 py-1 text-[10.5px] text-zinc-500">
              {L(`仅保留最近 ${lines.length} 行（已自动脱敏）`, `Showing latest ${lines.length} sanitized lines`)}
            </div>
          )}
          <pre
            ref={viewportRef}
            onScroll={handleScroll}
            data-testid="self-update-log-body"
            className="m-0 max-h-44 overflow-y-auto whitespace-pre-wrap break-words px-2.5 py-2 font-mono text-[11px] leading-[1.45] text-zinc-700"
          >
            {lines.length > 0
              ? lines.join('\n')
              : L('正在等待安装日志输出…', 'Waiting for update log output…')}
          </pre>
        </div>
      </Disclosure>
    </div>
  );
}

/**
 * 在线升级进度与日志面板：
 * - 以诚实的 4 段式阶段指示（检查版本 → 下载安装 → 校验 → 重启）与基于服务端 startedAt 的实时耗时替代纯转圈；
 * - 慢网长耗时安装（>= 5 分钟）下只要后台存活则展示诚实提示，绝不误报超时失败；
 * - 服务重启断连窗口展示独立重连状态，并保留最近日志不闪烁消失；
 * - 受控脱敏日志默认折叠，按需展开（零原生控件、零内部术语、亮暗主题自适应）。
 */
export function SelfUpdateProgressPanel({
  status,
  client,
  compact = false,
  onDismissFailure
}: SelfUpdateProgressPanelProps) {
  const L = useBi();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const display = resolveUpdateDisplayState(status, client, nowMs);

  useInterval(() => {
    setNowMs(Date.now());
  }, display.active ? 1_000 : undefined);

  const heading = useStageHeading(L, display.phase, display.reconnecting);
  const targetVersion = status?.progress?.targetVersion ?? client.watch?.targetVersion ?? status?.latestVersion;

  if (display.active) {
    const phaseAttr = display.reconnecting ? 'reconnecting' : (display.phase ?? 'pending');
    return (
      <div
        data-testid="self-update-progress-panel"
        data-update-phase={phaseAttr}
        className={`space-y-2.5 rounded-lg border border-zinc-200 bg-zinc-50/70 ${compact ? 'p-3' : 'mb-2 p-3'}`}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Spinner size={13} label={heading} className="shrink-0 text-zinc-500"/>
            <span className="min-w-0 truncate text-[12.5px] font-medium text-zinc-900">
              {heading}
            </span>
            {!compact && targetVersion && (
              <span className="shrink-0 rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-600">
                v{shortVersion(targetVersion)}
              </span>
            )}
          </div>
          <span
            data-testid="self-update-elapsed"
            className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums text-zinc-500"
          >
            <Clock size={11} className="shrink-0 opacity-75" aria-hidden="true"/>
            <span>{formatUpdateElapsed(display.elapsedMs)}</span>
          </span>
        </div>

        <div
          data-testid="self-update-stepper"
          aria-live="polite"
          className="grid grid-cols-4 gap-1.5"
        >
          {STAGE_ITEMS.map((stage, index) => {
            const done = index < display.stepIndex;
            const current = index === display.stepIndex;
            return (
              <div key={stage.phase} className="min-w-0 space-y-1">
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-200/80">
                  {done ? (
                    <div className="h-full w-full rounded-full bg-emerald-500"/>
                  ) : current ? (
                    <div className="ui-update-segment-active h-full w-full rounded-full"/>
                  ) : null}
                </div>
                <div
                  className={`truncate text-[10.5px] leading-tight ${
                    current
                      ? 'font-medium text-zinc-900'
                      : done
                        ? 'text-emerald-700 dark:text-emerald-300'
                        : 'text-zinc-400'
                  }`}
                >
                  {L(stage.zh, stage.en)}
                </div>
              </div>
            );
          })}
        </div>

        {display.reconnecting && (
          <p
            data-testid="self-update-reconnecting-hint"
            className="text-[11.5px] leading-4 text-zinc-500"
          >
            {L('服务正在重启，连接恢复后页面会自动刷新。', 'Service is restarting. This page will reload automatically once reconnected.')}
          </p>
        )}

        {display.isSlow && (
          <div
            data-testid="self-update-slow-hint"
            className="rounded-md border border-amber-200/80 bg-amber-50/80 px-2.5 py-1.5 text-[11.5px] leading-4 text-amber-800 dark:text-amber-300"
          >
            {L('仍在安装中，网络较慢可继续等待或展开日志查看进度。', 'Still installing — slow networks may take longer. Keep waiting or expand the log to inspect.')}
          </div>
        )}

        {display.logTail !== undefined && (
          <CollapsibleUpdateLog
            lines={display.logTail}
            truncated={display.logTruncated}
          />
        )}
      </div>
    );
  }

  if (display.failure) {
    return (
      <div
        role="alert"
        data-testid="self-update-error-panel"
        className={`space-y-2 rounded-lg border border-red-200/80 bg-red-50/70 ${compact ? 'p-3' : 'mb-2 p-3'}`}
      >
        <div className="flex items-start gap-2">
          <AlertTriangle size={14} className="mt-0.5 shrink-0 text-red-600 dark:text-red-300" aria-hidden="true"/>
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="text-[12px] font-medium text-red-700 dark:text-red-300">
              {L('上次升级未完成', 'Last update did not complete')}
            </div>
            <p className="break-words text-[11.5px] leading-4 text-red-700/90 dark:text-red-300/90">
              {display.failure.message}
            </p>
          </div>
          {display.failure.fromClient && onDismissFailure && (
            <button
              type="button"
              aria-label={L('关闭错误提示', 'Dismiss error')}
              onClick={onDismissFailure}
              className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-red-600/80 transition-colors hover:bg-red-100/70 hover:text-red-800 dark:text-red-300"
            >
              <X size={13}/>
            </button>
          )}
        </div>
        {display.failure.logTail && display.failure.logTail.length > 0 && (
          <CollapsibleUpdateLog
            lines={display.failure.logTail}
            truncated={display.failure.logTruncated}
          />
        )}
      </div>
    );
  }

  return null;
}
