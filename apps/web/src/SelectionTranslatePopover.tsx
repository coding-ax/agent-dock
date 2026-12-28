import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRightLeft, Check, Copy, Languages, RotateCw, Settings2, X } from 'lucide-react';
import { api, type ResolvedTranslateTargetLang } from './api';
import { useLlmAvailability } from './AiTextAssist';
import { ExitGate } from './ExitGate';
import { HoverTooltip } from './HoverTooltip';
import { useBi, useLocale } from './i18n';
import { useActiveShellMode } from './mobile/shell-mode';
import { normalizeQuotedText } from './selection-quote';
import {
  MAX_SELECTION_TRANSLATE_CHARS,
  computeTranslatePopoverPosition,
  formatTranslateErrorMessage,
  inferClientTargetLang,
  splitTranslatedInlineCode,
  type FormattedTranslateError,
  type SelectionTranslateRequest,
  type TranslatePopoverPlacement
} from './selection-translate';
import { copyText } from './session-context-menu';

export type TranslateCardStatus = 'loading' | 'streaming' | 'done' | 'unconfigured' | 'error';

export interface SelectionTranslateCardProps {
  status: TranslateCardStatus;
  translatedText: string;
  targetLang: ResolvedTranslateTargetLang;
  truncated?: boolean;
  error?: FormattedTranslateError | null;
  copied?: boolean;
  maxBodyHeight?: number;
  compact?: boolean;
  onToggleTargetLang?: () => void;
  onCopy?: () => void;
  onRetry?: () => void;
  onOpenLlmSettings?: () => void;
  onClose?: () => void;
}

/**
 * 划词翻译结果卡片纯展示层（独立导出，便于中英双语、各状态与主题静态回归单测）。
 */
export function SelectionTranslateCard({
  status,
  translatedText,
  targetLang,
  truncated = false,
  error = null,
  copied = false,
  maxBodyHeight = 260,
  compact = false,
  onToggleTargetLang,
  onCopy,
  onRetry,
  onOpenLlmSettings,
  onClose
}: SelectionTranslateCardProps) {
  const L = useBi();
  const isBusy = status === 'loading' || status === 'streaming';
  const canCopy = translatedText.trim().length > 0 && status !== 'error' && status !== 'unconfigured';
  const segments = useMemo(() => splitTranslatedInlineCode(translatedText), [translatedText]);
  const iconButtonClass = compact
    ? 'ui-press grid h-8 w-8 shrink-0 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-40'
    : 'ui-press grid h-7 w-7 shrink-0 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-40';

  const targetLangLabel = targetLang === 'zh-CN' ? L('中文', 'Chinese') : L('英文', 'English');
  const nextTargetTooltip = targetLang === 'zh-CN'
    ? L('切换为译为英文', 'Switch to English')
    : L('切换为译为中文', 'Switch to Chinese');

  return (
    <div className="flex flex-col overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-zinc-200/80 px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Languages size={14} className="shrink-0 text-zinc-500" aria-hidden="true" />
          <span className="truncate text-caption font-medium text-zinc-800">
            {isBusy ? L('翻译中', 'Translating') : L('译文', 'Translation')}
          </span>
          {isBusy && (
            <span
              aria-hidden="true"
              className="ui-live-dot h-1.5 w-1.5 shrink-0 rounded-full bg-info"
            />
          )}
          {status !== 'unconfigured' && error?.kind !== 'forbidden' && (
            <HoverTooltip content={nextTargetTooltip} side="top">
              <button
                type="button"
                data-testid="selection-translate-lang-toggle"
                disabled={isBusy}
                onClick={onToggleTargetLang}
                aria-label={nextTargetTooltip}
                className="ui-press inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-micro text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-45"
              >
                <ArrowRightLeft size={10} className="shrink-0" aria-hidden="true" />
                <span>{targetLangLabel}</span>
              </button>
            </HoverTooltip>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {canCopy && (
            <HoverTooltip content={copied ? L('已复制', 'Copied') : L('复制译文', 'Copy translation')} side="top">
              <button
                type="button"
                data-testid="selection-translate-copy"
                onClick={onCopy}
                aria-label={copied ? L('已复制译文', 'Translation copied') : L('复制译文', 'Copy translation')}
                className={iconButtonClass}
              >
                {copied
                  ? <Check size={13} className="ui-icon-pop text-success" aria-hidden="true" />
                  : <Copy size={13} aria-hidden="true" />}
              </button>
            </HoverTooltip>
          )}
          {(status === 'done' || (status === 'error' && error?.kind !== 'forbidden')) && (
            <HoverTooltip content={L('重新翻译', 'Retry translation')} side="top">
              <button
                type="button"
                data-testid="selection-translate-retry"
                onClick={onRetry}
                aria-label={L('重新翻译', 'Retry translation')}
                className={iconButtonClass}
              >
                <RotateCw size={13} aria-hidden="true" />
              </button>
            </HoverTooltip>
          )}
          <HoverTooltip content={L('关闭', 'Close')} side="top">
            <button
              type="button"
              data-testid="selection-translate-close"
              onClick={onClose}
              aria-label={L('关闭翻译', 'Close translation')}
              className={iconButtonClass}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </HoverTooltip>
        </div>
      </div>

      <div
        style={{ maxHeight: `${maxBodyHeight}px` }}
        className="overflow-y-auto overscroll-contain px-3.5 py-3"
      >
        {status === 'loading' && !translatedText ? (
          <div role="status" aria-label={L('正在翻译', 'Translating')} className="space-y-2 py-0.5">
            <div className="ui-status-pulse h-3.5 w-[90%] rounded-md bg-zinc-100" />
            <div className="ui-status-pulse h-3.5 w-[64%] rounded-md bg-zinc-100" />
          </div>
        ) : status === 'unconfigured' ? (
          <div data-testid="selection-translate-unconfigured" className="space-y-2.5">
            <p className="m-0 text-body leading-5 text-zinc-600">
              {error?.message ?? L('还没有可用的模型连接，配置后即可划词翻译。', 'No model connection configured yet. Set one up to translate selections.')}
            </p>
            {onOpenLlmSettings && (
              <button
                type="button"
                data-testid="selection-translate-open-settings"
                onClick={onOpenLlmSettings}
                className="ui-press inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent px-3 text-caption font-medium text-accent-fg transition-opacity hover:opacity-90"
              >
                <Settings2 size={13} aria-hidden="true" />
                <span>{L('去配置', 'Configure')}</span>
              </button>
            )}
          </div>
        ) : status === 'error' ? (
          <div role="alert" data-testid="selection-translate-error" className="space-y-2.5">
            <p className="m-0 text-body leading-5 text-danger">
              {error?.message ?? L('翻译失败，请稍后重试。', 'Translation failed. Please try again.')}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {error?.kind !== 'forbidden' && (
                <button
                  type="button"
                  data-testid="selection-translate-error-retry"
                  onClick={onRetry}
                  className="ui-press inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 text-caption font-medium text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-900"
                >
                  <RotateCw size={12} aria-hidden="true" />
                  <span>{L('重试', 'Retry')}</span>
                </button>
              )}
              {error?.kind === 'unauthorized' && onOpenLlmSettings && (
                <button
                  type="button"
                  onClick={onOpenLlmSettings}
                  className="ui-press inline-flex h-7 items-center gap-1 rounded-lg bg-accent px-2.5 text-caption font-medium text-accent-fg transition-opacity hover:opacity-90"
                >
                  <Settings2 size={12} aria-hidden="true" />
                  <span>{L('检查配置', 'Open Settings')}</span>
                </button>
              )}
            </div>
          </div>
        ) : (
          <div data-testid="selection-translate-result" className="select-text whitespace-pre-wrap break-words text-body leading-[1.7] text-zinc-800">
            {segments.map((segment, index) => (
              segment.kind === 'code'
                ? <code key={index} className="rounded bg-zinc-100 px-1 py-0.5 font-mono text-caption text-zinc-900">{segment.value}</code>
                : <span key={index}>{segment.value}</span>
            ))}
            {isBusy && (
              <span
                aria-hidden="true"
                className="ui-thinking-caret ml-0.5 inline-block h-3.5 w-0.5 align-middle bg-accent"
              />
            )}
            {truncated && status === 'done' && (
              <p className="mb-0 mt-2 text-micro text-zinc-400">
                {L('译文较长，已截断', 'Translation reached length limit')}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export interface SelectionTranslatePopoverProps {
  request: SelectionTranslateRequest | null;
  sessionId?: string;
  onClose(): void;
  onOpenLlmSettings?(): void;
}

/**
 * 时间线划词翻译结果浮层（Portal 挂在 document.body + 视口防溢出定位 + shadow-3 + ExitGate 成对退场）：
 * - 彻底脱离 ThinkingStep 的 `max-h-80 overflow-y-auto` 容器，零裁切；
 * - 关窗、按 Esc、点击外部、在外部更换选区、切换会话或卸载时立即 AbortController 中止在途流式翻译。
 */
export function SelectionTranslatePopover({
  request,
  sessionId,
  onClose,
  onOpenLlmSettings
}: SelectionTranslatePopoverProps) {
  const L = useBi();
  const locale = useLocale();
  const isPhoneShell = useActiveShellMode() === 'phone';
  const llm = useLlmAvailability();

  const [status, setStatus] = useState<TranslateCardStatus>('loading');
  const [translatedText, setTranslatedText] = useState('');
  const [targetLang, setTargetLang] = useState<ResolvedTranslateTargetLang>('zh-CN');
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<FormattedTranslateError | null>(null);
  const [copied, setCopied] = useState(false);
  const [coords, setCoords] = useState<TranslatePopoverPlacement | null>(null);

  const popoverRef = useRef<HTMLDivElement>(null);
  const abortStreamRef = useRef<(() => void) | null>(null);
  const runSeqRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);
  const requestRef = useRef(request);
  requestRef.current = request;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const prevSessionIdRef = useRef(sessionId);

  const stopActiveStream = useCallback(() => {
    abortStreamRef.current?.();
    abortStreamRef.current = null;
  }, []);

  const closeAndAbort = useCallback(() => {
    runSeqRef.current += 1;
    stopActiveStream();
    onCloseRef.current();
  }, [stopActiveStream]);

  const startTranslation = useCallback((
    activeRequest: SelectionTranslateRequest,
    explicitTarget?: ResolvedTranslateTargetLang
  ) => {
    stopActiveStream();
    const seq = ++runSeqRef.current;
    const predictedTarget = explicitTarget ?? inferClientTargetLang(activeRequest.text, locale);
    setTargetLang(predictedTarget);
    setTranslatedText('');
    setTruncated(false);
    setError(null);
    setCopied(false);

    if (activeRequest.text.trim().length > MAX_SELECTION_TRANSLATE_CHARS) {
      setStatus('error');
      setError(formatTranslateErrorMessage('TEXT_TOO_LONG', undefined, locale));
      return;
    }

    if (llm.state && !llm.configured) {
      setStatus('unconfigured');
      setError(formatTranslateErrorMessage('LLM_NOT_CONFIGURED', undefined, locale));
      return;
    }

    setStatus('loading');
    abortStreamRef.current = api.translateLlmStream(
      {
        text: activeRequest.text,
        targetLang: explicitTarget ?? 'auto',
        sourceKind: activeRequest.sourceKind,
        uiLocale: locale
      },
      {
        onMeta: meta => {
          if (runSeqRef.current !== seq) return;
          setTargetLang(meta.targetLang);
        },
        onDelta: chunk => {
          if (runSeqRef.current !== seq) return;
          if (!chunk) return;
          setStatus('streaming');
          setTranslatedText(prev => prev + chunk);
        },
        onDone: result => {
          if (runSeqRef.current !== seq) return;
          abortStreamRef.current = null;
          if (result.targetLang) setTargetLang(result.targetLang);
          setTranslatedText(prev => result.text || prev);
          setTruncated(Boolean(result.truncated));
          setStatus('done');
        },
        onFailed: err => {
          if (runSeqRef.current !== seq) return;
          abortStreamRef.current = null;
          const formatted = formatTranslateErrorMessage(err.code, err.message, locale);
          setError(formatted);
          setStatus(formatted.kind === 'unconfigured' ? 'unconfigured' : 'error');
        }
      }
    );
  }, [llm.configured, llm.state, locale, stopActiveStream]);

  // 每次新的翻译请求到来时启动（并中止任何旧请求）；置空时立即中止。
  useEffect(() => {
    if (!request) {
      runSeqRef.current += 1;
      stopActiveStream();
      return;
    }
    startTranslation(request);
    // 仅在 request.id 变化时触发一次，避免父组件或缓存微调重跑请求
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request?.id]);

  // 会话切换时中止并收起浮层
  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
      if (requestRef.current) closeAndAbort();
    }
  }, [sessionId, closeAndAbort]);

  // 卸载时清理在途请求与复制反馈定时器
  useEffect(() => {
    return () => {
      stopActiveStream();
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [stopActiveStream]);

  const recomputePosition = useCallback(() => {
    const active = requestRef.current;
    if (!active || typeof window === 'undefined') return;
    const measuredHeight = popoverRef.current?.getBoundingClientRect().height ?? 148;
    setCoords(
      computeTranslatePopoverPosition({
        anchorRect: active.rect,
        popoverHeight: measuredHeight > 0 ? measuredHeight : 148,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        preferPlacement: 'bottom',
        gap: isPhoneShell ? 12 : 10,
        margin: 12
      })
    );
  }, [isPhoneShell]);

  useLayoutEffect(() => {
    if (!request) {
      setCoords(null);
      return;
    }
    recomputePosition();
  }, [request, status, translatedText, error, recomputePosition]);

  useEffect(() => {
    if (!request) return;
    const el = popoverRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => recomputePosition());
    observer.observe(el);
    return () => observer.disconnect();
  }, [request, recomputePosition]);

  // 点击外部 / 按 Esc / 在浮层外换选区 / 视口缩放
  useEffect(() => {
    if (!request) return;

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && popoverRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest('.ui-tooltip')) return;
      closeAndAbort();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeAndAbort();
      }
    };

    const onSelectionChange = () => {
      const active = requestRef.current;
      if (!active) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      const anchorNode = sel.anchorNode;
      if (anchorNode && popoverRef.current?.contains(anchorNode)) return;
      const nextText = normalizeQuotedText(sel.toString());
      if (nextText && nextText !== active.text) {
        closeAndAbort();
      }
    };

    const onResize = () => recomputePosition();

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('selectionchange', onSelectionChange);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('selectionchange', onSelectionChange);
      window.removeEventListener('resize', onResize);
    };
  }, [request, closeAndAbort, recomputePosition]);

  const handleCopy = useCallback(async () => {
    const content = translatedText.trim();
    if (!content) return;
    const result = await copyText(content);
    if (!result.ok) return;
    setCopied(true);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopied(false);
    }, 1600);
  }, [translatedText]);

  const handleRetry = useCallback(() => {
    const active = requestRef.current;
    if (!active) return;
    startTranslation(active, targetLang);
  }, [startTranslation, targetLang]);

  const handleToggleTargetLang = useCallback(() => {
    const active = requestRef.current;
    if (!active) return;
    const nextLang: ResolvedTranslateTargetLang = targetLang === 'zh-CN' ? 'en-US' : 'zh-CN';
    startTranslation(active, nextLang);
  }, [startTranslation, targetLang]);

  const handleOpenSettings = useCallback(() => {
    closeAndAbort();
    onOpenLlmSettings?.();
  }, [closeAndAbort, onOpenLlmSettings]);

  if (typeof document === 'undefined') return null;

  const fallbackCoords = request
    ? computeTranslatePopoverPosition({
        anchorRect: request.rect,
        popoverHeight: 148,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        preferPlacement: 'bottom',
        gap: isPhoneShell ? 12 : 10,
        margin: 12
      })
    : null;
  const activeCoords = coords ?? fallbackCoords;

  return createPortal(
    <ExitGate open={Boolean(request)} ms={150}>
      {request && activeCoords && (
        <div
          ref={popoverRef}
          role="dialog"
          aria-modal="false"
          aria-label={L('划词翻译', 'Selection Translation')}
          data-selection-translate-popover=""
          data-testid="selection-translate-popover"
          data-placement={activeCoords.placement}
          style={{
            left: `${activeCoords.left}px`,
            top: `${activeCoords.top}px`,
            width: `${activeCoords.width}px`
          }}
          className="ui-popover fixed z-[60] rounded-2xl bg-elevated text-zinc-900 shadow-3"
        >
          <SelectionTranslateCard
            status={status}
            translatedText={translatedText}
            targetLang={targetLang}
            truncated={truncated}
            error={error}
            copied={copied}
            maxBodyHeight={activeCoords.maxBodyHeight}
            compact={isPhoneShell}
            onToggleTargetLang={handleToggleTargetLang}
            onCopy={() => void handleCopy()}
            onRetry={handleRetry}
            onOpenLlmSettings={onOpenLlmSettings ? handleOpenSettings : undefined}
            onClose={closeAndAbort}
          />
        </div>
      )}
    </ExitGate>,
    document.body
  );
}
