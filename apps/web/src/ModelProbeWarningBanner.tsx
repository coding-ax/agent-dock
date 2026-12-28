import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, ChevronRight, Copy, RefreshCw } from 'lucide-react';
import type { Locale } from '@agent-dock/agent-dock-shared';
import { Disclosure } from './Disclosure';
import { useBi, useLocale } from './i18n';

const CJK_RE = /[\u4e00-\u9fff]/;

/**
 * 将服务端返回的中文探测告警收敛为简洁、符合当前界面语言（zh-CN / en-US）的提示文案，
 * 去除与顶部标题/重试按钮重复的尾巴文案，并在英文界面下避免中文泄漏。
 */
export function localizeModelProbeWarning(warning: string | undefined, locale: Locale): string {
  const trimmed = warning?.trim() ?? '';
  if (!trimmed) {
    return locale === 'en-US'
      ? 'Could not refresh available models from the Agent.'
      : '未能读取最新的可用模型列表。';
  }
  if (locale === 'en-US') {
    if (!CJK_RE.test(trimmed)) return trimmed;
    if (trimmed.includes('连续超时')) {
      return 'Repeated timeouts while checking models. Retry when ready.';
    }
    if (trimmed.includes('超时')) {
      return 'Timed out while reading Agent models.';
    }
    if (trimmed.includes('当前默认模型不被网关或 Agent 支持')) {
      return 'The configured default model is not supported by this Agent or gateway.';
    }
    if (trimmed.includes('配置加载失败')) {
      return 'Failed to load Agent configuration. Check the config format and CLI version.';
    }
    if (trimmed.includes('请求失败')) {
      return 'Failed to reach the server for Agent models.';
    }
    return 'Could not load live models from the Agent.';
  }

  // zh-CN：去掉与横幅标题（展示上次缓存）或重试按钮重复的赘余后缀，保持精炼
  const concise = trimmed
    .replace(/\s*正在显示上次成功读取的选项[，,。]?/g, '')
    .replace(/[，,]?\s*(?:暂时使用备用信息[，,]?\s*)?(?:稍后)?可(?:手动)?重新读取[。.]?$/g, '。')
    .replace(/\s+/g, ' ')
    .trim();
  return concise || trimmed;
}

export interface ModelProbeWarningBannerProps {
  warning?: string;
  warningDetail?: string;
  /** 是否在探测失败的同时仍展示本地/服务端上次缓存的模型列表。 */
  usingCachedModels: boolean;
  refreshing: boolean;
  onRetry(): void;
  mobileSheet?: boolean;
  /** `strip` 用于紧贴搜索栏下方的无缝告警条（零套娃）；`card` 用于独立列表顶部。 */
  variant?: 'strip' | 'card';
}

export function ModelProbeWarningBanner({
  warning,
  warningDetail,
  usingCachedModels,
  refreshing,
  onRetry,
  mobileSheet = false,
  variant = 'strip'
}: ModelProbeWarningBannerProps) {
  const L = useBi();
  const locale = useLocale();
  const trimmedWarning = warning?.trim();
  const trimmedDetail = warningDetail?.trim();
  const userToggledRef = useRef(false);
  const [detailExpanded, setDetailExpanded] = useState(!usingCachedModels);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => {
    window.clearTimeout(copyTimerRef.current);
  }, []);

  useEffect(() => {
    if (!userToggledRef.current) {
      setDetailExpanded(!usingCachedModels);
    }
  }, [usingCachedModels]);

  if (!trimmedWarning && !trimmedDetail) return null;

  const summaryText = localizeModelProbeWarning(trimmedWarning, locale);
  const singleLinePreview = trimmedDetail ? trimmedDetail.replace(/\s+/g, ' ').trim() : '';

  const handleCopyDetail = () => {
    if (!trimmedDetail) return;
    const markCopied = () => {
      setCopied(true);
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
    };
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(trimmedDetail).then(markCopied).catch(() => undefined);
    }
  };

  const containerClass = variant === 'card'
    ? `mb-2 rounded-xl border border-amber-200/90 bg-amber-50/80 ${mobileSheet ? 'px-3.5 py-2.5' : 'px-2.5 py-2'}`
    : `shrink-0 border-b border-amber-200/80 bg-amber-50/75 ${mobileSheet ? 'px-3.5 py-2.5' : 'px-2.5 py-2'}`;

  return (
    <div
      role="status"
      data-testid="composer-model-warning"
      data-using-cached={usingCachedModels ? 'true' : 'false'}
      data-has-detail={trimmedDetail ? 'true' : 'false'}
      className={containerClass}
    >
      <div className="flex items-start gap-2">
        <AlertTriangle size={mobileSheet ? 15 : 13} strokeWidth={1.9} className="mt-0.5 shrink-0 text-warning"/>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <span
              data-testid="composer-model-warning-title"
              className={`min-w-0 truncate font-medium text-zinc-900 ${mobileSheet ? 'text-body' : 'text-caption'}`}
            >
              {usingCachedModels
                ? L('实时探测失败 · 当前为上次缓存', 'Live check failed · Cached list')
                : L('模型列表探测失败', 'Model probe failed')}
            </span>
            <button
              type="button"
              disabled={refreshing}
              data-testid="composer-model-warning-retry"
              onClick={onRetry}
              className={`ui-press inline-flex shrink-0 items-center gap-1 rounded-lg border border-amber-200 bg-white font-medium text-zinc-700 transition-colors hover:bg-amber-100/70 hover:text-zinc-900 disabled:cursor-wait disabled:opacity-50 ${
                mobileSheet ? 'h-8 px-2.5 text-caption' : 'h-6 px-2 text-micro'
              }`}
            >
              <RefreshCw size={11} className={refreshing ? 'animate-spin' : ''}/>
              <span>{refreshing ? L('重试中…', 'Retrying…') : L('重试', 'Retry')}</span>
            </button>
          </div>
          <p
            data-testid="composer-model-warning-message"
            className={`mt-0.5 break-words text-zinc-600 ${mobileSheet ? 'text-caption' : 'text-micro'}`}
          >
            {summaryText}
          </p>
        </div>
      </div>

      {trimmedDetail && (
        <div className="mt-1.5 pl-5">
          <div className="flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              data-testid="composer-model-warning-detail-toggle"
              aria-expanded={detailExpanded}
              onClick={() => {
                userToggledRef.current = true;
                setDetailExpanded(current => !current);
              }}
              className={`ui-press inline-flex min-w-0 flex-1 items-center gap-1 rounded-md text-left text-zinc-600 transition-colors hover:text-zinc-900 ${
                mobileSheet ? 'min-h-[32px] py-0.5 text-caption' : 'py-0.5 text-micro'
              }`}
            >
              <ChevronRight
                size={12}
                className={`shrink-0 text-zinc-400 transition-transform duration-150 ${detailExpanded ? 'rotate-90' : ''}`}
              />
              <span className="shrink-0 font-medium">
                {detailExpanded ? L('收起错误摘要', 'Hide error details') : L('错误摘要', 'Error details')}
              </span>
              {!detailExpanded && (
                <span
                  data-testid="composer-model-warning-detail-preview"
                  className="min-w-0 flex-1 truncate font-mono text-zinc-500"
                >
                  {singleLinePreview}
                </span>
              )}
            </button>
            {detailExpanded && (
              <button
                type="button"
                data-testid="composer-model-warning-copy"
                onClick={handleCopyDetail}
                className={`ui-press inline-flex shrink-0 items-center gap-1 rounded-md border border-amber-200/80 bg-white text-zinc-600 transition-colors hover:bg-amber-100/60 hover:text-zinc-900 ${
                  mobileSheet ? 'h-7 px-2 text-caption' : 'h-5 px-1.5 text-micro'
                }`}
              >
                {copied ? <Check size={10} className="text-success"/> : <Copy size={10}/>}
                <span>{copied ? L('已复制', 'Copied') : L('复制', 'Copy')}</span>
              </button>
            )}
          </div>
          <Disclosure open={detailExpanded}>
            <pre
              data-testid="composer-model-warning-detail"
              className="mt-1 max-h-28 overflow-y-auto overscroll-contain whitespace-pre-wrap break-words rounded-lg border border-amber-200/70 bg-white/85 px-2 py-1.5 font-mono text-micro text-zinc-700 select-text [overflow-wrap:anywhere]"
            >
              {trimmedDetail}
            </pre>
          </Disclosure>
        </div>
      )}
    </div>
  );
}
