import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Switch } from 'antd';
import {
  AlertTriangle,
  Bot,
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  Image as ImageIcon,
  ListChecks,
  LoaderCircle,
  Maximize2,
  MessageSquare,
  Moon,
  RotateCcw,
  Scan,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Terminal,
  User,
  Wrench,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react';
import type { Agent, Session } from './api';
import { HoverTooltip } from './HoverTooltip';
import { useBi, useLocale } from './i18n';
import { modelBadge, modelBadgeText } from './model-label';
import { sessionLabel } from './session-groups';
import { useResolvedTheme } from './theme';
import type { TimelineTurn } from './timeline';
import { SlidingSegmented } from './ui-controls';
import { useModalFocusTrap } from './useModalFocusTrap';
import { TraceShareCard } from './TraceShareCard';
import {
  buildTraceShareEntries,
  collectSelectableTraceItems,
  computeDefaultSelectionForTurn,
  filterTraceSectionsForExport,
  formatTraceImageFilename,
  includeActivitiesForSelectedTurns,
  resolveDefaultAnchorTurnId,
  selectOnlyMessageIds,
  toggleMaskedBlockKey,
  toggleSelectionId,
  type SelectableTraceItem,
  type TraceDetailLevel,
  type TraceImageScope,
  type TraceShareCardTheme
} from './trace-image-export-model';
import {
  copyPngBlobToClipboard,
  downloadPngBlob,
  rasterizeShareCardToBlob
} from './trace-image-rasterize';

const ImageLightbox = lazy(() => import('./ImageLightbox'));

export interface TraceImageExportDialogProps {
  session: Session;
  agent?: Agent;
  turns: readonly TimelineTurn[];
  sentPromptByTaskId?: ReadonlyMap<string, string>;
  enableRichBlocks?: boolean;
  initialScope?: TraceImageScope;
  initialAnchorTurnId?: string;
  initialAnchorItemId?: string;
  initialSelectedIds?: readonly string[];
  initialTraceDetail?: TraceDetailLevel;
  onPickOnTimeline?: (selectedIds: readonly string[]) => void;
  onExported?: (message: string) => void;
  onClose(): void;
}

interface RenderedPreviewState {
  url: string;
  blob: Blob;
  width: number;
  height: number;
  scale: number;
}

function SelectableItemIcon({ kind }: { kind: SelectableTraceItem['kind'] }) {
  if (kind === 'user' || kind === 'assistant_reply') return <User size={12} className="shrink-0 text-zinc-500"/>;
  if (kind === 'assistant') return <Bot size={12} className="shrink-0 text-zinc-700"/>;
  if (kind === 'activity' || kind === 'tool') return <Wrench size={12} className="shrink-0 text-zinc-500"/>;
  if (kind === 'terminal') return <Terminal size={12} className="shrink-0 text-zinc-500"/>;
  return <AlertTriangle size={12} className="shrink-0 text-amber-600"/>;
}

export function TraceImageExportDialog({
  session,
  agent,
  turns,
  sentPromptByTaskId,
  enableRichBlocks = true,
  initialScope = 'with_prompt',
  initialAnchorTurnId,
  initialAnchorItemId,
  initialSelectedIds,
  initialTraceDetail,
  onPickOnTimeline,
  onExported,
  onClose
}: TraceImageExportDialogProps) {
  const L = useBi();
  const locale = useLocale();
  const appResolvedTheme = useResolvedTheme();

  const panelRef = useRef<HTMLDivElement>(null);
  const copyBtnRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const renderGenerationRef = useRef(0);

  const title = sessionLabel(session, agent?.name);
  const assistantLabel = agent?.name?.trim() || session.agentId || 'Agent';
  const modelLabel = modelBadgeText(modelBadge(session.model, session.reasoningEffort));

  const selectableItems = useMemo(
    () => collectSelectableTraceItems(turns, { sentPromptByTaskId, assistantLabel, locale }),
    [turns, sentPromptByTaskId, assistantLabel, locale]
  );

  const anchorTurnId = useMemo(
    () => resolveDefaultAnchorTurnId(turns, initialAnchorTurnId),
    [turns, initialAnchorTurnId]
  );

  const hasAnyActivity = useMemo(
    () => selectableItems.some(item => item.kind === 'activity'),
    [selectableItems]
  );

  const initialSelectionSet = useMemo(() => {
    if (initialSelectedIds && initialSelectedIds.length > 0) {
      return new Set(initialSelectedIds);
    }
    const defaults = computeDefaultSelectionForTurn(
      turns,
      anchorTurnId,
      initialScope === 'reply_only' ? 'reply_only' : 'with_prompt',
      false
    );
    if (defaults.length > 0) return new Set(defaults);
    return selectOnlyMessageIds(selectableItems.slice(-4));
  }, [initialSelectedIds, turns, anchorTurnId, initialScope, selectableItems]);

  const initialSelectedHasActivity = useMemo(
    () => selectableItems.some(item => item.kind === 'activity' && initialSelectionSet.has(item.id)),
    [selectableItems, initialSelectionSet]
  );

  const [scope, setScope] = useState<TraceImageScope>(initialScope);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => initialSelectionSet);
  const [traceDetail, setTraceDetail] = useState<TraceDetailLevel>(
    initialTraceDetail ?? (initialSelectedHasActivity ? 'compact' : 'messages_only')
  );
  const [showTopicEyebrow, setShowTopicEyebrow] = useState(true);
  const [hideSenderAndTime, setHideSenderAndTime] = useState(false);
  const [autoRedact, setAutoRedact] = useState(true);
  const [cardTheme, setCardTheme] = useState<TraceShareCardTheme>(appResolvedTheme);
  const [showFooterAndQr, setShowFooterAndQr] = useState(true);
  const [maskedBlockKeys, setMaskedBlockKeys] = useState<Set<string>>(() => new Set());

  const [viewMode, setViewMode] = useState<'edit' | 'rendered'>('edit');
  const [renderedPreview, setRenderedPreview] = useState<RenderedPreviewState | null>(null);
  const [renderingPreview, setRenderingPreview] = useState(false);
  const [renderedZoom, setRenderedZoom] = useState<'fit' | number>('fit');
  const [lightboxOpen, setLightboxOpen] = useState(false);

  const [downloading, setDownloading] = useState(false);
  const [copying, setCopying] = useState(false);
  const [copiedJustNow, setCopiedJustNow] = useState(false);
  const [feedbackError, setFeedbackError] = useState<string>();

  const busy = downloading || copying;

  useModalFocusTrap({
    panel: panelRef,
    initial: copyBtnRef,
    dismissible: !busy && !lightboxOpen,
    onDismiss: onClose
  });

  // 释放 ObjectURL，避免反复渲染造成内存泄漏
  const renderedUrlRef = useRef<string | null>(null);
  const replaceRenderedPreview = useCallback((next: RenderedPreviewState | null) => {
    if (renderedUrlRef.current && renderedUrlRef.current !== next?.url) {
      URL.revokeObjectURL(renderedUrlRef.current);
    }
    renderedUrlRef.current = next?.url ?? null;
    setRenderedPreview(next);
  }, []);

  useEffect(() => {
    return () => {
      if (renderedUrlRef.current) {
        URL.revokeObjectURL(renderedUrlRef.current);
        renderedUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!copiedJustNow) return;
    const timer = window.setTimeout(() => setCopiedJustNow(false), 2_000);
    return () => window.clearTimeout(timer);
  }, [copiedJustNow]);

  const filteredSections = useMemo(
    () =>
      filterTraceSectionsForExport({
        turns,
        scope,
        anchorTurnId,
        anchorItemId: initialAnchorItemId,
        selectedIds,
        traceDetail
      }),
    [turns, scope, anchorTurnId, initialAnchorItemId, selectedIds, traceDetail]
  );

  const { entries, autoRedactionCount } = useMemo(
    () =>
      buildTraceShareEntries({
        sections: filteredSections,
        assistantLabel,
        autoRedact,
        traceDetail,
        locale
      }),
    [filteredSections, assistantLabel, autoRedact, traceDetail, locale]
  );

  const activeEntryIds = useMemo(() => new Set(entries.map(entry => entry.id)), [entries]);
  const visibleMaskedCount = useMemo(() => {
    let count = 0;
    for (const key of maskedBlockKeys) {
      const idx = key.indexOf(':b');
      const stepIdx = key.indexOf(':step:');
      const splitAt = idx >= 0 && stepIdx >= 0 ? Math.min(idx, stepIdx) : Math.max(idx, stepIdx);
      const itemId = splitAt > 0 ? key.slice(0, splitAt) : key;
      if (activeEntryIds.has(itemId)) count += 1;
    }
    return count;
  }, [maskedBlockKeys, activeEntryIds]);

  const handleToggleMaskBlock = useCallback((blockKey: string) => {
    setMaskedBlockKeys(prev => toggleMaskedBlockKey(prev, blockKey));
    setFeedbackError(undefined);
  }, []);

  const handleResetManualMasks = useCallback(() => {
    setMaskedBlockKeys(new Set());
  }, []);

  const handleScopeChange = (nextScope: TraceImageScope) => {
    setScope(nextScope);
    setFeedbackError(undefined);
    if (nextScope === 'multiple' && selectedIds.size === 0) {
      const defaults = computeDefaultSelectionForTurn(turns, anchorTurnId, 'with_prompt', traceDetail !== 'messages_only');
      setSelectedIds(new Set(defaults.length > 0 ? defaults : selectableItems.slice(-2).map(item => item.id)));
    }
  };

  const handleTraceDetailChange = (nextDetail: TraceDetailLevel) => {
    setTraceDetail(nextDetail);
    setFeedbackError(undefined);
    if (scope === 'multiple' && nextDetail !== 'messages_only') {
      setSelectedIds(prev => includeActivitiesForSelectedTurns(selectableItems, prev));
    }
  };

  const activeScopeHasActivity = useMemo(() => {
    if (!hasAnyActivity || scope === 'reply_only') return false;
    if (scope === 'with_prompt') {
      return selectableItems.some(item => item.kind === 'activity' && item.turnId === anchorTurnId);
    }
    const selectedTurnIds = new Set(selectableItems.filter(item => selectedIds.has(item.id)).map(item => item.turnId));
    return selectableItems.some(item => item.kind === 'activity' && (selectedIds.has(item.id) || selectedTurnIds.has(item.turnId)));
  }, [hasAnyActivity, scope, selectableItems, anchorTurnId, selectedIds]);

  const handleToggleSelectableItem = (item: SelectableTraceItem) => {
    setSelectedIds(prev => {
      const next = toggleSelectionId(prev, item.id);
      if (item.kind === 'activity' && next.has(item.id) && traceDetail === 'messages_only') {
        setTraceDetail('compact');
      }
      return next;
    });
  };

  const renderCardBlob = useCallback(async () => {
    const node = cardRef.current;
    if (!node) throw new Error(L('预览卡片尚未就绪，请稍后再试', 'Preview card is not ready yet.'));
    const backgroundColor = cardTheme === 'dark' ? '#121316' : '#f3f4f7';
    return rasterizeShareCardToBlob(node, { scale: 2, backgroundColor });
  }, [cardTheme, L]);

  const generateRenderedPreview = useCallback(async () => {
    if (entries.length === 0) {
      replaceRenderedPreview(null);
      return;
    }
    const gen = ++renderGenerationRef.current;
    setRenderingPreview(true);
    setFeedbackError(undefined);
    try {
      // 等待 React 提交完当前配置变化（如 Mermaid / 暗色切换 / 打码替换）后再捕获
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      const result = await renderCardBlob();
      if (gen !== renderGenerationRef.current) return;
      const url = URL.createObjectURL(result.blob);
      replaceRenderedPreview({
        url,
        blob: result.blob,
        width: result.width,
        height: result.height,
        scale: result.scale
      });
    } catch (err) {
      if (gen !== renderGenerationRef.current) return;
      setFeedbackError(
        err instanceof Error
          ? err.message
          : L('渲染图片失败，请重试', 'Failed to render image preview. Please try again.')
      );
    } finally {
      if (gen === renderGenerationRef.current) {
        setRenderingPreview(false);
      }
    }
  }, [entries.length, renderCardBlob, replaceRenderedPreview, L]);

  // 处于「查看渲染图」模式时，任意设置或脱敏变更都会自动重渲最新高清图
  useEffect(() => {
    if (viewMode !== 'rendered') return;
    const timer = window.setTimeout(() => {
      void generateRenderedPreview();
    }, 160);
    return () => window.clearTimeout(timer);
  }, [
    viewMode,
    entries,
    cardTheme,
    showTopicEyebrow,
    hideSenderAndTime,
    showFooterAndQr,
    maskedBlockKeys,
    generateRenderedPreview
  ]);

  const handleToggleViewMode = () => {
    if (viewMode === 'edit') {
      setRenderedZoom('fit');
      setViewMode('rendered');
    } else {
      setViewMode('edit');
    }
  };

  const handleDownloadPng = async () => {
    if (busy || entries.length === 0) return;
    setDownloading(true);
    setFeedbackError(undefined);
    try {
      const result = viewMode === 'rendered' && renderedPreview && !renderingPreview
        ? renderedPreview
        : await renderCardBlob();
      const filename = formatTraceImageFilename(title || session.id);
      downloadPngBlob(result.blob, filename);
      onExported?.(L(`已导出图片：${filename}`, `Image saved: ${filename}`));
    } catch (err) {
      setFeedbackError(
        err instanceof Error
          ? err.message
          : L('导出 PNG 失败，请稍后重试', 'Failed to download PNG. Please try again.')
      );
    } finally {
      setDownloading(false);
    }
  };

  const handleCopyImage = async () => {
    if (busy || entries.length === 0) return;
    setCopying(true);
    setFeedbackError(undefined);
    try {
      const result = viewMode === 'rendered' && renderedPreview && !renderingPreview
        ? renderedPreview
        : await renderCardBlob();
      const copyRes = await copyPngBlobToClipboard(result.blob);
      if (copyRes.ok) {
        setCopiedJustNow(true);
        onExported?.(L('已复制图片到剪贴板', 'Copied image to clipboard'));
      } else if (copyRes.reason === 'unsupported') {
        setFeedbackError(
          L(
            '当前浏览器上下文不支持直接复制图片（如非 HTTPS 局域网地址），请点击「下载 PNG」保存。',
            'Clipboard image copy is unavailable in this browser context. Please use "Download PNG" instead.'
          )
        );
      } else {
        setFeedbackError(
          L(
            '写入系统剪贴板失败（可能未授予剪贴板权限），请改用「下载 PNG」保存。',
            'Failed to write image to clipboard (permission may be blocked). Please use "Download PNG" instead.'
          )
        );
      }
    } catch (err) {
      setFeedbackError(
        err instanceof Error
          ? err.message
          : L('生成图片失败，请稍后重试', 'Failed to generate image. Please try again.')
      );
    } finally {
      setCopying(false);
    }
  };

  const zoomPercent = renderedZoom === 'fit' ? L('适应', 'Fit') : `${Math.round(renderedZoom * 100)}%`;

  const stepZoom = (delta: number) => {
    setRenderedZoom(prev => {
      const base = prev === 'fit' ? 1 : prev;
      const next = Math.min(2, Math.max(0.5, Math.round((base + delta) * 100) / 100));
      return next;
    });
  };

  return (
    <div
      className="ui-overlay fixed inset-0 z-50 grid place-items-center bg-scrim/40 p-2 sm:p-4"
      onMouseDown={event => {
        if (!busy && !lightboxOpen && event.currentTarget === event.target) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="trace-image-export-title"
        data-testid="trace-image-export-dialog"
        className="ui-dialog flex h-[min(92dvh,880px)] w-full max-w-[1180px] flex-col overflow-hidden rounded-[18px] border border-zinc-200 bg-white shadow-[0_28px_88px_rgba(24,24,27,.26)] outline-none"
      >
        {/* Top Modal Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-zinc-200/80 px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <h2
              id="trace-image-export-title"
              className="truncate text-[15px] font-semibold tracking-[-.015em] text-zinc-900"
            >
              {L('导出对话图片', 'Export as Image')}
            </h2>
            <HoverTooltip content={L('切换图片浅色 / 暗色主题', 'Switch light / dark card theme')}>
              <button
                type="button"
                data-testid="share-header-theme-badge"
                onClick={() => setCardTheme(prev => (prev === 'dark' ? 'light' : 'dark'))}
                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-zinc-200 bg-zinc-50 px-2.5 py-0.5 text-[11.5px] font-medium text-zinc-600 transition-colors hover:border-zinc-300 hover:bg-zinc-100 hover:text-zinc-900"
              >
                {cardTheme === 'dark' ? <Moon size={11.5}/> : <Sun size={11.5}/>}
                <span>{cardTheme === 'dark' ? L('暗色', 'Dark') : L('浅色', 'Light')}</span>
              </button>
            </HoverTooltip>
            <span className="hidden min-w-0 truncate text-[12px] text-zinc-400 sm:inline">
              · {title}
            </span>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label={L('关闭弹窗', 'Close dialog')}
            data-testid="share-dialog-close-btn"
            className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-40"
          >
            <X size={15}/>
          </button>
        </div>

        {/* Two-Column Studio Workspace */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
          {/* Left Control Sidebar */}
          <aside
            data-testid="share-studio-sidebar"
            className="flex max-h-[38dvh] w-full shrink-0 flex-col gap-4 overflow-y-auto border-b border-zinc-200/80 bg-zinc-50/45 px-4 py-4 lg:max-h-none lg:w-[312px] lg:border-b-0 lg:border-r sm:px-5"
          >
            {/* 1. Export Content */}
            <section className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-[.06em] text-zinc-400">
                  {L('导出内容', 'Content')}
                </span>
                <span className="text-[11px] tabular-nums text-zinc-400">
                  {L(`${entries.length} 项`, `${entries.length} ${entries.length === 1 ? 'item' : 'items'}`)}
                </span>
              </div>

              <SlidingSegmented<TraceImageScope>
                ariaLabel={L('导出内容范围', 'Content scope')}
                value={scope}
                onChange={handleScopeChange}
                size="sm"
                className="w-full"
                itemClassName="px-1.5 text-[11.5px]"
                options={[
                  {
                    value: 'multiple',
                    ariaLabel: L('自选内容', 'Custom selection'),
                    label: <span data-testid="share-scope-multiple">{L('自选内容', 'Custom')}</span>
                  },
                  {
                    value: 'with_prompt',
                    ariaLabel: L('完整问答（含提问与回复）', 'Full turn (prompt & reply)'),
                    label: <span data-testid="share-scope-with_prompt">{L('完整问答', 'Full Turn')}</span>
                  },
                  {
                    value: 'reply_only',
                    ariaLabel: L('仅助手回复', 'Assistant reply only'),
                    label: <span data-testid="share-scope-reply_only">{L('助手回复', 'Assistant')}</span>
                  }
                ]}
              />

              {/* Multi-select inline checklist + timeline picker shortcut */}
              {scope === 'multiple' && (
                <div
                  data-testid="share-multiselect-panel"
                  className="space-y-2 rounded-xl border border-zinc-200/90 bg-white p-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                    <span className="font-medium text-zinc-700 tabular-nums">
                      {L(`已选 ${selectedIds.size} / ${selectableItems.length}`, `${selectedIds.size} / ${selectableItems.length} selected`)}
                    </span>
                    <div className="flex items-center gap-2 text-zinc-500">
                      <button
                        type="button"
                        data-testid="share-multi-select-all"
                        onClick={() => setSelectedIds(new Set(selectableItems.map(item => item.id)))}
                        className="hover:text-zinc-900 hover:underline"
                      >
                        {L('全选', 'All')}
                      </button>
                      <button
                        type="button"
                        data-testid="share-multi-select-messages"
                        onClick={() => setSelectedIds(selectOnlyMessageIds(selectableItems))}
                        className="hover:text-zinc-900 hover:underline"
                      >
                        {L('仅对话', 'Messages')}
                      </button>
                      <button
                        type="button"
                        data-testid="share-multi-select-clear"
                        onClick={() => setSelectedIds(new Set())}
                        className="hover:text-zinc-900 hover:underline"
                      >
                        {L('清空', 'Clear')}
                      </button>
                    </div>
                  </div>

                  <div className="max-h-[172px] space-y-1 overflow-y-auto pr-0.5">
                    {selectableItems.map(item => {
                      const checked = selectedIds.has(item.id);
                      return (
                        <button
                          key={item.id}
                          type="button"
                          role="checkbox"
                          aria-checked={checked}
                          data-testid={`share-multi-item-${item.id}`}
                          onClick={() => handleToggleSelectableItem(item)}
                          className={`flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                            checked ? 'bg-zinc-100/90 text-zinc-900' : 'text-zinc-500 hover:bg-zinc-50'
                          }`}
                        >
                          <span
                            aria-hidden="true"
                            className={`mt-0.5 grid h-3.5 w-3.5 shrink-0 place-items-center rounded-[4px] border ${
                              checked
                                ? 'border-accent bg-accent text-accent-fg'
                                : 'border-zinc-300 bg-white text-transparent'
                            }`}
                          >
                            <Check size={9.5} strokeWidth={3}/>
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-1 text-[11.5px] font-medium leading-4">
                              <SelectableItemIcon kind={item.kind}/>
                              <span className="truncate">{item.label}</span>
                              <span className="ml-auto shrink-0 text-[10px] text-zinc-400">
                                #{item.turnIndex + 1}
                              </span>
                            </span>
                            <span className="mt-0.5 block truncate text-[11px] leading-4 text-zinc-500">
                              {item.preview}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {onPickOnTimeline && (
                    <button
                      type="button"
                      data-testid="share-pick-on-timeline-btn"
                      onClick={() => onPickOnTimeline([...selectedIds])}
                      className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-[11.5px] font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-100 hover:text-zinc-900"
                    >
                      <ListChecks size={13}/>
                      <span>{L('返回对话重新勾选', 'Reselect in Conversation')}</span>
                    </button>
                  )}
                </div>
              )}

              {/* Trace Detail Level */}
              {activeScopeHasActivity && (
                <div className="space-y-1.5 pt-0.5">
                  <div className="flex items-center justify-between gap-2 text-[12px]">
                    <span className="font-medium text-zinc-700">{L('执行过程', 'Execution Trace')}</span>
                  </div>
                  <SlidingSegmented<TraceDetailLevel>
                    ariaLabel={L('执行过程展示级别', 'Trace detail level')}
                    value={traceDetail}
                    onChange={handleTraceDetailChange}
                    size="xs"
                    className="w-full"
                    options={[
                      {
                        value: 'messages_only',
                        label: <span data-testid="share-detail-messages_only">{L('隐藏过程', 'Hide')}</span>
                      },
                      {
                        value: 'compact',
                        label: <span data-testid="share-detail-compact">{L('摘要', 'Summary')}</span>
                      },
                      {
                        value: 'expanded',
                        label: <span data-testid="share-detail-expanded">{L('详细', 'Detailed')}</span>
                      }
                    ]}
                  />
                </div>
              )}

              {/* Topic Header Toggle */}
              <div className="flex items-center justify-between gap-3 pt-1">
                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium text-zinc-800">
                    {L('显示顶部标题栏', 'Show Header')}
                  </div>
                  <div className="text-[11px] leading-4 text-zinc-500">
                    {L('展示会话标题、时间与内容条数', 'Session title, time & item count')}
                  </div>
                </div>
                <Switch
                  size="small"
                  checked={showTopicEyebrow}
                  aria-label={L('显示顶部标题栏', 'Show Header')}
                  data-testid="share-toggle-eyebrow"
                  onChange={setShowTopicEyebrow}
                />
              </div>
            </section>

            <div className="border-t border-zinc-200/75"/>

            {/* 2. Privacy & Redaction */}
            <section className="space-y-3">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[.06em] text-zinc-400">
                <ShieldCheck size={12.5} className="text-emerald-600"/>
                <span>{L('隐私保护', 'Privacy')}</span>
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium text-zinc-800">
                    {L('隐藏身份与时间', 'Hide Sender & Time')}
                  </div>
                  <div className="text-[11px] leading-4 text-zinc-500">
                    {L('匿名化角色名称并移除时间戳', 'Use generic roles and remove timestamps')}
                  </div>
                </div>
                <Switch
                  size="small"
                  checked={hideSenderAndTime}
                  aria-label={L('隐藏身份与时间', 'Hide Sender & Time')}
                  data-testid="share-toggle-anonymize"
                  onChange={setHideSenderAndTime}
                />
              </div>

              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[12.5px] font-medium text-zinc-800">
                      {L('敏感信息自动脱敏', 'Auto-Redact Secrets & Paths')}
                    </span>
                    {autoRedact && autoRedactionCount > 0 && (
                      <span
                        data-testid="share-autoredact-count-badge"
                        className="rounded-full bg-emerald-50 px-1.5 py-px text-[10.5px] font-medium tabular-nums text-emerald-700"
                      >
                        {L(`已脱敏 ${autoRedactionCount} 处`, `${autoRedactionCount} redacted`)}
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 text-[11px] leading-4 text-zinc-500">
                    {L(
                      '自动遮蔽本地路径、密钥 Token、请求头、IP 与认证凭证',
                      'Masks local paths, API keys/tokens, headers, IPs & credentials'
                    )}
                  </div>
                </div>
                <div className="pt-0.5">
                  <Switch
                    size="small"
                    checked={autoRedact}
                    aria-label={L('敏感信息自动脱敏', 'Auto-Redact Secrets & Paths')}
                    data-testid="share-toggle-autoredact"
                    onChange={setAutoRedact}
                  />
                </div>
              </div>

              {/* Manual Click-to-Mask Status Box */}
              <div
                data-testid="share-manual-mask-panel"
                className={`rounded-xl border px-3 py-2.5 text-[11.5px] leading-4 transition-colors ${
                  visibleMaskedCount > 0
                    ? 'border-amber-200/90 bg-amber-50/75 text-amber-900'
                    : 'border-zinc-200/90 bg-white text-zinc-500'
                }`}
              >
                {visibleMaskedCount > 0 ? (
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
                      <EyeOff size={13} className="shrink-0 text-amber-600"/>
                      <span className="truncate tabular-nums" data-testid="share-manual-mask-count">
                        {L(
                          `已局部遮蔽 ${visibleMaskedCount} 处内容`,
                          `${visibleMaskedCount} ${visibleMaskedCount === 1 ? 'block' : 'blocks'} redacted`
                        )}
                      </span>
                    </span>
                    <button
                      type="button"
                      data-testid="share-manual-mask-reset"
                      onClick={handleResetManualMasks}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-amber-200 bg-white px-2 py-0.5 text-[11px] font-medium text-amber-900 transition-colors hover:bg-amber-100/70"
                    >
                      <RotateCcw size={10.5}/>
                      <span>{L('恢复', 'Reset')}</span>
                    </button>
                  </div>
                ) : (
                  <div className="flex items-start gap-2">
                    <EyeOff size={13} className="mt-0.5 shrink-0 text-zinc-400"/>
                    <span>
                      {L(
                        '点击右侧任意段落、代码或步骤即可局部遮蔽。',
                        'Click any paragraph, code block, or step on the right to redact it.'
                      )}
                    </span>
                  </div>
                )}
              </div>
            </section>

            <div className="border-t border-zinc-200/75"/>

            {/* 3. Appearance & Branding Footer */}
            <section className="space-y-3">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[.06em] text-zinc-400">
                <SlidersHorizontal size={12}/>
                <span>{L('样式与署名', 'Appearance')}</span>
              </div>

              <div className="space-y-1.5">
                <div className="text-[12.5px] font-medium text-zinc-800">{L('图片主题', 'Theme')}</div>
                <SlidingSegmented<TraceShareCardTheme>
                  ariaLabel={L('图片主题', 'Theme')}
                  value={cardTheme}
                  onChange={setCardTheme}
                  size="sm"
                  className="w-full"
                  options={[
                    {
                      value: 'light',
                      ariaLabel: L('浅色主题', 'Light theme'),
                      label: (
                        <span data-testid="share-theme-light" className="inline-flex items-center gap-1.5">
                          <Sun size={12.5}/>
                          <span>{L('浅色', 'Light')}</span>
                        </span>
                      )
                    },
                    {
                      value: 'dark',
                      ariaLabel: L('暗色主题', 'Dark theme'),
                      label: (
                        <span data-testid="share-theme-dark" className="inline-flex items-center gap-1.5">
                          <Moon size={12.5}/>
                          <span>{L('暗色', 'Dark')}</span>
                        </span>
                      )
                    }
                  ]}
                />
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium text-zinc-800">
                    {L('显示来源页脚与二维码', 'Show Footer & QR Code')}
                  </div>
                  <div className="text-[11px] leading-4 text-zinc-500">
                    {L('底部附带 AgentDock 标识与项目二维码', 'Include AgentDock branding and repo QR')}
                  </div>
                </div>
                <Switch
                  size="small"
                  checked={showFooterAndQr}
                  aria-label={L('显示来源页脚与二维码', 'Show Footer & QR Code')}
                  data-testid="share-toggle-footer"
                  onChange={setShowFooterAndQr}
                />
              </div>
            </section>
          </aside>

          {/* Right Live Preview / Rendered Inspection Stage */}
          <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-zinc-100/75">
            {/* Stage Top Bar */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-200/70 bg-white/80 px-4 py-2 text-[11.5px] text-zinc-500 backdrop-blur-sm">
              {viewMode === 'edit' ? (
                <>
                  <span data-testid="share-preview-hint" className="inline-flex items-center gap-1.5">
                    <EyeOff size={12.5} className="shrink-0 text-zinc-400"/>
                    <span>
                      {L(
                        '点击预览中的任意内容块即可遮蔽或恢复',
                        'Click any block in the preview to redact or restore it'
                      )}
                    </span>
                  </span>
                  <span className="shrink-0 rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-mono text-[10.5px] text-zinc-500">
                    720px · @2x PNG
                  </span>
                </>
              ) : (
                <>
                  <span className="inline-flex items-center gap-1.5 font-medium text-zinc-700">
                    <ImageIcon size={12.5} className="shrink-0 text-zinc-500"/>
                    <span>{L('成品预览', 'Image Preview')}</span>
                    {renderedPreview && (
                      <span
                        data-testid="share-rendered-dimensions"
                        className="rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-mono text-[10.5px] font-normal text-zinc-500"
                      >
                        {renderedPreview.width} × {renderedPreview.height} · @{renderedPreview.scale}x
                      </span>
                    )}
                  </span>

                  <div className="flex items-center gap-1">
                    <HoverTooltip content={L('缩小', 'Zoom out')}>
                      <button
                        type="button"
                        disabled={!renderedPreview || (typeof renderedZoom === 'number' && renderedZoom <= 0.5)}
                        onClick={() => stepZoom(-0.25)}
                        aria-label={L('缩小', 'Zoom out')}
                        className="grid h-6 w-6 place-items-center rounded-md border border-zinc-200 bg-white text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40"
                      >
                        <ZoomOut size={12.5}/>
                      </button>
                    </HoverTooltip>
                    <button
                      type="button"
                      disabled={!renderedPreview}
                      onClick={() => setRenderedZoom(prev => (prev === 'fit' ? 1 : 'fit'))}
                      className="h-6 min-w-[44px] rounded-md border border-zinc-200 bg-white px-1.5 text-[11px] font-medium tabular-nums text-zinc-700 hover:bg-zinc-50 disabled:opacity-40"
                    >
                      {zoomPercent}
                    </button>
                    <HoverTooltip content={L('放大', 'Zoom in')}>
                      <button
                        type="button"
                        disabled={!renderedPreview || (typeof renderedZoom === 'number' && renderedZoom >= 2)}
                        onClick={() => stepZoom(0.25)}
                        aria-label={L('放大', 'Zoom in')}
                        className="grid h-6 w-6 place-items-center rounded-md border border-zinc-200 bg-white text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40"
                      >
                        <ZoomIn size={12.5}/>
                      </button>
                    </HoverTooltip>
                    <HoverTooltip content={L('适应画布', 'Fit to canvas')}>
                      <button
                        type="button"
                        disabled={!renderedPreview}
                        onClick={() => setRenderedZoom('fit')}
                        aria-label={L('适应画布', 'Fit to canvas')}
                        className="grid h-6 w-6 place-items-center rounded-md border border-zinc-200 bg-white text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40"
                      >
                        <Scan size={12}/>
                      </button>
                    </HoverTooltip>
                    <HoverTooltip content={L('全屏灯箱缩放查看', 'Open fullscreen lightbox')}>
                      <button
                        type="button"
                        data-testid="share-open-lightbox-btn"
                        disabled={!renderedPreview}
                        onClick={() => setLightboxOpen(true)}
                        aria-label={L('全屏灯箱缩放查看', 'Open fullscreen lightbox')}
                        className="inline-flex h-6 items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 text-[11px] font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40"
                      >
                        <Maximize2 size={11.5}/>
                        <span className="hidden sm:inline">{L('全屏', 'Lightbox')}</span>
                      </button>
                    </HoverTooltip>
                  </div>
                </>
              )}
            </div>

            {/* Live Card Scrollable Viewport (kept mounted even in rendered mode so DOM capture always has true geometry) */}
            <div className="relative min-h-0 flex-1 overflow-hidden">
              <div
                aria-hidden={viewMode === 'rendered'}
                className="h-full w-full overflow-auto px-4 py-6 sm:px-6"
              >
                <div className="mx-auto flex w-fit min-w-full justify-center">
                  <TraceShareCard
                    ref={cardRef}
                    sessionId={session.id}
                    sessionTitle={title}
                    agentId={session.agentId}
                    agentName={agent?.name}
                    modelLabel={modelLabel}
                    entries={entries}
                    cardTheme={cardTheme}
                    showTopicEyebrow={showTopicEyebrow}
                    hideSenderAndTime={hideSenderAndTime}
                    showFooterAndQr={showFooterAndQr}
                    enableRichBlocks={enableRichBlocks}
                    maskedBlockKeys={maskedBlockKeys}
                    onToggleMaskBlock={handleToggleMaskBlock}
                    interactive={viewMode === 'edit'}
                  />
                </div>
              </div>

              {/* Rendered PNG Inspection Overlay */}
              {viewMode === 'rendered' && (
                <div
                  data-testid="share-rendered-overlay"
                  className="absolute inset-0 z-10 overflow-auto bg-zinc-100/95 px-4 py-6 backdrop-blur-[2px] sm:px-6"
                >
                  {renderingPreview && !renderedPreview ? (
                    <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-2.5 text-[12.5px] text-zinc-500">
                      <LoaderCircle size={20} className="animate-spin text-zinc-600"/>
                      <span>{L('正在渲染高清图片…', 'Rendering high-res image…')}</span>
                    </div>
                  ) : renderedPreview ? (
                    <div className="relative mx-auto flex min-h-full w-fit min-w-full flex-col items-center justify-start">
                      {renderingPreview && (
                        <div className="mb-3 inline-flex items-center gap-1.5 rounded-full border border-zinc-200 bg-white px-3 py-1 text-[11.5px] text-zinc-600 shadow-sm">
                          <LoaderCircle size={12} className="animate-spin"/>
                          <span>{L('正在更新渲染图…', 'Updating preview…')}</span>
                        </div>
                      )}
                      <button
                        type="button"
                        onClick={() => setLightboxOpen(true)}
                        aria-label={L('点击全屏查看渲染图', 'Click to inspect rendered image in fullscreen')}
                        className="group relative inline-block w-fit cursor-zoom-in overflow-hidden rounded-xl border border-zinc-200/90 bg-transparent p-0 shadow-[0_14px_40px_rgba(15,23,42,.12)] transition-shadow hover:shadow-[0_18px_48px_rgba(15,23,42,.18)]"
                      >
                        <img
                          data-testid="share-rendered-image"
                          src={renderedPreview.url}
                          alt={L(`${title} 图片预览`, `${title} image preview`)}
                          style={
                            renderedZoom === 'fit'
                              ? {
                                  width: `${Math.round(renderedPreview.width / renderedPreview.scale)}px`,
                                  maxWidth: '100%',
                                  height: 'auto',
                                  display: 'block'
                                }
                              : {
                                  width: `${Math.round((renderedPreview.width / renderedPreview.scale) * renderedZoom)}px`,
                                  maxWidth: 'none',
                                  height: 'auto',
                                  display: 'block'
                                }
                          }
                        />
                      </button>
                    </div>
                  ) : (
                    <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-2 text-[12.5px] text-zinc-500">
                      <MessageSquare size={18} className="text-zinc-400"/>
                      <span>{L('当前没有可渲染的内容，请先选择消息。', 'Nothing selected to render.')}</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Inline Error / Fallback Notice */}
        {feedbackError && (
          <div
            role="alert"
            data-testid="share-export-feedback-error"
            className="flex shrink-0 items-center gap-2 border-t border-amber-200 bg-amber-50/90 px-4 py-2 text-[12px] text-amber-900 sm:px-5"
          >
            <AlertTriangle size={14} className="shrink-0 text-amber-600"/>
            <span className="min-w-0 flex-1 break-words">{feedbackError}</span>
            <button
              type="button"
              onClick={() => setFeedbackError(undefined)}
              aria-label={L('关闭提示', 'Dismiss notice')}
              className="shrink-0 rounded p-0.5 text-amber-700 hover:bg-amber-100"
            >
              <X size={13}/>
            </button>
          </div>
        )}

        {/* Bottom Action Bar */}
        <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-t border-zinc-200/80 bg-white px-4 py-3 sm:px-5">
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="share-toggle-rendered-btn"
              disabled={entries.length === 0}
              onClick={handleToggleViewMode}
              className={`ui-press inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[12.5px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                viewMode === 'rendered'
                  ? 'border-zinc-300 bg-zinc-100 text-zinc-900 hover:bg-zinc-200/70'
                  : 'border-zinc-200 bg-white text-zinc-700 hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900'
              }`}
            >
              {viewMode === 'rendered' ? <EyeOff size={13.5}/> : <Eye size={13.5}/>}
              <span>
                {viewMode === 'rendered'
                  ? L('返回编辑', 'Back to Edit')
                  : L('预览成品图', 'Preview Image')}
              </span>
            </button>
          </div>

          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              data-testid="share-download-png-btn"
              disabled={busy || entries.length === 0}
              onClick={() => void handleDownloadPng()}
              className="ui-press inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-800 transition-colors hover:border-zinc-300 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {downloading ? <LoaderCircle size={13} className="animate-spin"/> : <Download size={13.5}/>}
              <span>{downloading ? L('生成中…', 'Rendering…') : L('下载 PNG', 'Download PNG')}</span>
            </button>

            <button
              ref={copyBtnRef}
              type="button"
              data-testid="share-copy-image-btn"
              disabled={busy || entries.length === 0}
              onClick={() => void handleCopyImage()}
              className="ui-press inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent px-3.5 text-[12.5px] font-medium text-accent-fg shadow-[0_1px_2px_rgba(0,0,0,.14)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {copying ? (
                <LoaderCircle size={13} className="animate-spin"/>
              ) : copiedJustNow ? (
                <Check size={13.5} className="ui-icon-pop"/>
              ) : (
                <Copy size={13}/>
              )}
              <span>
                {copying
                  ? L('正在复制…', 'Copying…')
                  : copiedJustNow
                    ? L('已复制', 'Copied')
                    : L('复制图片', 'Copy Image')}
              </span>
            </button>
          </div>
        </footer>
      </div>

      {/* Fullscreen Zoomable Lightbox for Rendered PNG */}
      {lightboxOpen && renderedPreview && (
        <Suspense fallback={null}>
          <ImageLightbox
            src={renderedPreview.url}
            alt={L(`${title} · 对话图片`, `${title} · Conversation Image`)}
            downloadName={formatTraceImageFilename(title || session.id)}
            open={lightboxOpen}
            onClose={() => setLightboxOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
}

export default TraceImageExportDialog;
