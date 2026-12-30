import { type Dispatch, type ReactNode, type RefObject, type SetStateAction, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useEventListener } from 'ahooks';
import { AlertCircle, ArrowUp, AudioLines, BookOpen, BrainCircuit, Check, ChevronDown, ChevronRight, CornerDownLeft, CornerDownRight, Cpu, File, FilePenLine, FileText, Folder, FolderOpen, Gauge, ImageIcon, ListEnd, Paperclip, Plus, Puzzle, RefreshCw, RotateCcw, Search, Settings2, ShieldAlert, Sparkles, Square, Terminal as TerminalIcon, Undo2, X, Zap } from 'lucide-react';
import { Switch } from 'antd';
import { ASK_USER_QUESTION_XML_TAG, BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, defaultOutputPluginRegistry, formatModelDisplayId, isOutputPluginSupportedOnChannel, isValidAgentExtraModelId, localizeOutputPluginDisplay, type OutputPluginCapabilities, type OutputPluginChannel, type OutputPluginRegistry, type SessionOrchestratorMode } from '@agent-dock/agent-dock-shared';
import { api, type Agent, type AgentModel, type EngineCapabilities, type ExecutionEngineId, type LlmAssistContext, type SessionUsageDetail, type SkillReference, type Task } from './api';
import { usePaperReadingAllowed } from './paper-reading/paper-access';
import type { QueuedTask } from './timeline';
import { describeQueuedTask, type QueuedTaskDisplayTone } from './queued-task-display';
import { AgentIcon } from './AgentIcon';
import { AiTextAssistControl, AiUndoCapsule, useAiFlash } from './AiTextAssist';
import { ComposerCascadePopover } from './ComposerCascadePopover';
import { ComposerEditor, type ComposerEditorHandle } from './ComposerEditor';
import { ComposerModelCascadePicker, ReasoningEffortBars, resolveCascadePickerLayout, resolveReasoningEffortLevel } from './ComposerModelCascadePicker';
import { ExitGate } from './ExitGate';
import { HoverTooltip } from './HoverTooltip';
import { Spinner } from './Loaders';
import { ModelProbeWarningBanner } from './ModelProbeWarningBanner';
import { ModelVendorLogo } from './ModelVendorLogo';
import { PluginIcon } from './output-plugins/PluginIcon';
import { composerKeyAction, createCompositionGuard } from './composer-keyboard';
import { getSuperagentModeOptions, getSuperagentShortStatus, getSuperagentTooltip, SuperagentPlaceholder } from './composer-superagent';
import { useComposerEditorMode, useComposerSendShortcut, type ComposerEditorMode } from './composer-prefs';
import { isMac, modKeyLabel } from './useShortcuts';
import { composerSubmitValue, filterAgentModels, filterWorkspaceOptions, isExplicitWorkspacePath, isUploadAbortError, referenceFromUpload, replaceSlashQuery, resolveTopLeftPopoverPlacement, resolveWorkspaceEnterTarget, shouldDismissComposerPanel, slashQuery, uploadSessionFile, workspaceLabel as displayWorkspaceLabel, type ComposerPopoverPlacement, type ComposerReference, type ContextStats, type ModelReadiness, type PendingUpload } from './composer-utils';
import { useApproxTokens } from './token-count';
import { isPdfFilePath } from './paper-reading/paper-utils';
import { useDockStore, type PaperQuotePayload } from './store';
import type { LiveStreamTpsResult } from './live-tps';
import { useBi, useLocale } from './i18n';
import {
  blurActiveEditableElement,
  isTouchOrMobileViewport,
  shouldAutoFocusPanelInput,
  useIsMobileViewport,
  useVisualViewportOverlayStyle
} from './mobile-ui';
import { useActiveShellMode } from './mobile/shell-mode';
import { useMobileSheetStore } from './mobile/sheet-store';

export interface ComposerOutputPluginItem {
  id: string;
  name: string;
  description: string;
  icon: string;
  tagName: string;
  syntaxKind?: 'xml' | 'markdown-blocks' | 'card-slot';
  defaultEnabled?: boolean;
  builtin: boolean;
  /** 本会话或草稿当前生效状态。 */
  enabled: boolean;
  /** 全局默认状态。 */
  globalEnabled: boolean;
  /** 本会话或草稿显式覆写（boolean = 覆写，null = 跟随全局默认）。 */
  override: boolean | null;
  /** 可选通道能力声明，用于标注「仅 Web/桌面 · 飞书不支持」等通道边界。 */
  capabilities?: OutputPluginCapabilities;
  supportedChannels?: OutputPluginChannel[];
  unsupportedChannels?: OutputPluginChannel[];
}

function pluginSupportsLarkChannel(plugin: ComposerOutputPluginItem): boolean {
  if (plugin.unsupportedChannels?.includes('lark')) return false;
  if (plugin.supportedChannels?.length) return plugin.supportedChannels.includes('lark');
  if (plugin.capabilities) {
    return isOutputPluginSupportedOnChannel({
      capabilities: plugin.capabilities,
      supportedChannels: plugin.supportedChannels,
      unsupportedChannels: plugin.unsupportedChannels
    }, 'lark');
  }
  return true;
}

type SendMode = 'queue' | 'interrupt';
type ComposerCommand = { name: string; description: string };
type ComposerPanel = 'commands' | 'models' | 'reasoning' | 'agent' | 'engine' | 'superagent' | 'workspace' | 'systemPrompt' | 'plugins' | 'tools' | undefined;

const supportedCommands = new Set(['goal', 'plan', 'fast']);
const EMPTY_WORKSPACE_OPTIONS: readonly string[] = [];

function useDismissComposerPanel(
  popover: RefObject<HTMLDivElement | null>,
  panel: ComposerPanel,
  setPanel: Dispatch<SetStateAction<ComposerPanel>>,
  enabled = true
) {
  // capture 阶段监听：面板内的按钮会在 click 时改状态，冒泡阶段判断会慢一拍。
  // enable 交给 ahooks，省掉手写的「if (!panel) return」与增删监听。
  useEventListener('pointerdown', event => {
    const target = event.target;
    if (!(target instanceof Node)) return;
    const insidePopover = Boolean(popover.current?.contains(target))
      || (target instanceof Element && Boolean(target.closest('[data-ai-assist-portal]')));
    const onPanelTrigger = target instanceof Element && Boolean(target.closest('[data-composer-panel-trigger]'));
    if (shouldDismissComposerPanel({ insidePopover, onPanelTrigger })) setPanel(undefined);
  }, { target: () => document, capture: true, enable: Boolean(panel) && enabled });
}

/**
 * 队列只在末尾新增时滚到最新一条：刚发的消息要看得见。队首被取走、取消或编辑时不动，
 * 别把正在面板里翻的人拽走。
 */
function useScrollToNewestQueued(tasks: QueuedTask[]) {
  const ref = useRef<HTMLDivElement>(null);
  const newestId = tasks.at(-1)?.id;
  useLayoutEffect(() => {
    const list = ref.current;
    if (list && newestId) list.scrollTop = list.scrollHeight;
  }, [newestId]);
  return ref;
}

const QUEUE_BADGE_TONE_CLASS: Record<QueuedTaskDisplayTone, string> = {
  sky: 'border-sky-200/90 bg-sky-50 text-sky-700 dark:text-sky-300',
  emerald: 'border-emerald-200/90 bg-emerald-50 text-emerald-700 dark:text-emerald-300',
  amber: 'border-amber-200/90 bg-amber-50 text-amber-700 dark:text-amber-300',
  zinc: 'border-zinc-200 bg-zinc-100 text-zinc-600'
};

const QUEUE_ICON_TONE_CLASS: Record<QueuedTaskDisplayTone, string> = {
  sky: 'text-sky-600 dark:text-sky-400',
  emerald: 'text-emerald-600 dark:text-emerald-400',
  amber: 'text-amber-600 dark:text-amber-400',
  zinc: 'text-zinc-500'
};

export function QueuedTasks({ tasks, cancellingTaskId, steeringTaskId, editingTaskId, outputPluginRegistry = defaultOutputPluginRegistry, onCancel, onSteer, onEdit }: { tasks: QueuedTask[]; cancellingTaskId?: string; steeringTaskId?: string; editingTaskId?: string; outputPluginRegistry?: OutputPluginRegistry; onCancel(id: string): void; onSteer(id: string): void; onEdit(task: Task): void }) {
  const L = useBi();
  const locale = useLocale();
  const listRef = useScrollToNewestQueued(tasks);
  if (!tasks.length) return null;
  const busy = Boolean(cancellingTaskId) || Boolean(steeringTaskId) || Boolean(editingTaskId);
  return <div data-testid="queued-tasks-panel" className="ui-queue-panel mx-2.5 overflow-hidden rounded-t-2xl border border-b-0 border-zinc-200/80 bg-white shadow-2 sm:mx-4">
    <div className="flex items-center gap-2 border-b border-zinc-100 px-3 py-2 text-[12px] font-medium text-zinc-500 sm:px-3.5">
      <ListEnd size={13} className="shrink-0"/>
      <span className="shrink-0">{L("等待发送", "Waiting to send")}</span>
      <span className="shrink-0 rounded-full bg-zinc-100 px-1.5 py-0.5 text-[12px] tabular-nums">{tasks.length}</span>
      {steeringTaskId && <span role="status" className="ml-auto inline-flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-orange-700 dark:text-orange-300"><Spinner size={11} label={L("正在打断", "Interrupting")}/><span className="ui-shimmer-text truncate">{L("正在打断当前回复…", "Interrupting current reply…")}</span></span>}
    </div>
    <div ref={listRef} className="max-h-28 overflow-y-auto">{tasks.map(task => {
      // pending：刚提交、服务端还没确认，没有任务 id 可操作。按钮照常显示、只是点不动——
      // 这个状态通常只有几十毫秒，按钮先变灰再变亮反而像闪了一下。
      const isEditing = editingTaskId === task.id;
      const isSteering = steeringTaskId === task.id;
      const display = describeQueuedTask(task, locale, outputPluginRegistry);
      const inert = busy || Boolean(task.pending);
      const dim = task.pending ? 'pointer-events-none' : 'disabled:opacity-30';
      const rowTone = isEditing
        ? 'bg-blue-50/80 ring-1 ring-inset ring-blue-200/70'
        : isSteering
          ? 'bg-orange-50/85 text-zinc-900 ring-1 ring-inset ring-orange-200/80'
          : 'text-zinc-600 hover:bg-zinc-50';
      const tone = display.tone ?? 'sky';
      const iconToneClass = QUEUE_ICON_TONE_CLASS[tone];
      const badgeToneClass = QUEUE_BADGE_TONE_CLASS[tone];
      const rowIcon = display.isInteraction
        ? (display.iconName === 'shield-off'
            ? <ShieldAlert size={13} className={`shrink-0 ${iconToneClass}`}/>
            : <PluginIcon name={display.iconName} size={13} className={`shrink-0 ${iconToneClass}`}/>)
        : <CornerDownRight size={13} className="shrink-0 text-zinc-400"/>;
      const cancelLabel = display.isInteraction
        ? L(`取消排队并解锁卡片：${display.fullText}`, `Cancel queued and unlock card: ${display.fullText}`)
        : L(`取消排队：${display.fullText}`, `Cancel queued: ${display.fullText}`);
      return <div key={task.id} data-queue-task-id={task.id} data-queue-kind={display.kind} data-queue-interaction={display.isInteraction ? 'true' : undefined} data-pending={task.pending ? '' : undefined} data-steering={isSteering ? '' : undefined} className={`ui-queue-row group flex items-center gap-1.5 px-3 py-2 text-[12px] transition-colors sm:gap-2.5 sm:px-3.5 ${rowTone}`}>
        {isEditing ? <>
          <Undo2 size={13} className="shrink-0 text-blue-600"/>
          <span className="min-w-0 flex-1 truncate text-zinc-400 line-through decoration-zinc-300" title={display.fullText}>{display.summary}</span>
          <span className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-accent px-2 py-0.5 text-[12px] font-medium text-white"><CornerDownLeft size={10}/>{L("已退回输入框", "Returned to input")}</span>
        </> : isSteering ? <>
          <Zap size={13} className="shrink-0 animate-pulse text-orange-700 dark:text-orange-300"/>
          {display.badge && <span data-queue-badge={display.kind} className={`shrink-0 rounded-full border px-1.5 py-px text-[11px] font-medium leading-4 ${badgeToneClass}`}>{display.badge}</span>}
          <span className="min-w-0 flex-1 truncate font-medium text-zinc-900" title={display.fullText}>{display.summary}</span>
          <button type="button" disabled aria-busy="true" className="inline-flex h-6 shrink-0 cursor-wait items-center gap-1.5 whitespace-nowrap rounded-md bg-orange-100/90 px-2 text-[12px] font-medium text-orange-700 dark:text-orange-300"><Spinner size={11} label={L("正在打断", "Interrupting")}/><span>{L("正在打断…", "Interrupting…")}</span></button>
        </> : <>
          {rowIcon}
          {display.badge && <span data-queue-badge={display.kind} className={`shrink-0 rounded-full border px-1.5 py-px text-[11px] font-medium leading-4 ${badgeToneClass}`}>{display.badge}</span>}
          <span className="min-w-0 flex-1 truncate" title={display.fullText}>{display.summary}</span>
          <span className="hidden shrink-0 text-[12px] text-zinc-400 sm:inline">{L("排队中", "Queued")}</span>
          {display.editable && <button type="button" disabled={inert} onClick={() => onEdit(task)} aria-label={L(`编辑：${display.fullText}`, `Edit: ${display.fullText}`)} title={L("退回输入框编辑", "Edit in input")} className={`ui-press grid h-6 w-6 shrink-0 place-items-center rounded-md text-zinc-400 hover:bg-zinc-200 hover:text-zinc-700 focus-visible:opacity-100 ${dim}`}><FilePenLine size={12}/></button>}
          <button type="button" disabled={inert} onClick={() => onSteer(task.id)} className={`ui-press h-6 shrink-0 whitespace-nowrap rounded-md px-2 text-[12px] font-medium hover:bg-zinc-900 hover:text-white ${task.pending ? 'pointer-events-none' : 'disabled:opacity-35'}`}>{L("立即发送", "Send now")}</button>
          <button type="button" disabled={inert} onClick={() => onCancel(task.id)} aria-label={cancelLabel} title={display.isInteraction ? L("取消排队并解锁卡片", "Cancel queued and unlock card") : L("取消排队", "Cancel queued")} className={`ui-press grid h-6 w-6 shrink-0 place-items-center rounded-md text-zinc-400 hover:bg-zinc-200 hover:text-zinc-700 ${dim}`}><X size={12}/></button>
        </>}
      </div>;
    })}</div>
  </div>;
}

export interface ComposerModelPanelProps {
  models: AgentModel[];
  modelQuery: string;
  onModelQueryChange(value: string): void;
  activeModelId?: string;
  switchingModel: boolean;
  pendingModel?: string;
  refreshingModels: boolean;
  allowCustomModel: boolean;
  effectiveEngine: ExecutionEngineId;
  modelReadiness: ModelReadiness;
  modelWarning?: string;
  modelWarningDetail?: string;
  onModelChange(model: string): void;
  onSaveExtraModel?(model: string): Promise<void> | void;
  savingExtraModel?: boolean;
  onRefreshModels(): void;
  onClose(): void;
  /** 覆盖搜索框自动聚焦策略；默认在桌面细指针下自动聚焦，在移动端/触屏设备上严禁自动拉起软键盘。 */
  autoFocusSearch?: boolean;
  /** 移动端底部抽屉态：放大触控热区、头部展示关闭按钮并撑满抽屉滚动区。 */
  mobileSheet?: boolean;
}

function getModelDisplayId(model: Pick<AgentModel, 'id' | 'displayId'>): string {
  return model.displayId || formatModelDisplayId(model.id);
}

export function ComposerModelPanel({
  models,
  modelQuery,
  onModelQueryChange,
  activeModelId,
  switchingModel,
  pendingModel,
  refreshingModels,
  allowCustomModel,
  effectiveEngine,
  modelReadiness,
  modelWarning,
  modelWarningDetail,
  onModelChange,
  onSaveExtraModel,
  savingExtraModel = false,
  onRefreshModels,
  onClose,
  autoFocusSearch,
  mobileSheet = false
}: ComposerModelPanelProps) {
  const L = useBi();
  const resolvedAutoFocus = autoFocusSearch ?? shouldAutoFocusPanelInput();
  const visibleModels = useMemo(() => filterAgentModels(models, modelQuery), [models, modelQuery]);
  const trimmedCustomModel = modelQuery.trim();
  const matchedKnownModel = trimmedCustomModel
    ? models.find(m => m.id === trimmedCustomModel || getModelDisplayId(m) === trimmedCustomModel)
    : undefined;
  const canApplyCustomModel = Boolean(
    allowCustomModel
    && trimmedCustomModel
    && isValidAgentExtraModelId(trimmedCustomModel)
    && !matchedKnownModel
  );
  const activeModelDisplayId = activeModelId ? formatModelDisplayId(activeModelId) : undefined;
  const activeCustomModel = Boolean(
    activeModelId
    && !models.some(m => m.id === activeModelId)
    && !trimmedCustomModel
  );
  const activeModelAwaitingCatalog = Boolean(activeCustomModel && models.length === 0 && refreshingModels);
  const customMatchesActive = Boolean(
    canApplyCustomModel
    && (trimmedCustomModel === activeModelId || trimmedCustomModel === activeModelDisplayId)
  );
  const hasModelWarning = Boolean(modelWarning?.trim() || modelWarningDetail?.trim());

  const applyCustomAndSave = (modelId: string) => {
    if (onSaveExtraModel) void onSaveExtraModel(modelId);
    if (modelId !== activeModelId) onModelChange(modelId);
    onClose();
  };

  return (
    <div data-testid="composer-models-popover" className={mobileSheet ? 'flex min-h-0 flex-1 flex-col' : undefined}>
      <div className={`flex shrink-0 items-center border-b border-zinc-100 ${mobileSheet ? 'px-4 py-2.5' : 'px-3 py-2.5'}`}>
        <Gauge size={mobileSheet ? 15 : 13} className="mr-2 shrink-0 text-zinc-500"/>
        <span className={mobileSheet ? 'text-[14px] font-semibold text-zinc-900' : 'text-xs font-semibold'}>
          {allowCustomModel ? L("选择或输入模型 ID", "Select or Enter Model ID") : L("切换模型", "Switch Model")}
        </span>
        {refreshingModels && <span className="ml-auto text-[12px] text-zinc-400">{L("正在刷新…", "Refreshing…")}</span>}
        <HoverTooltip content={refreshingModels ? L("正在刷新模型列表", "Refreshing models") : L("刷新模型列表", "Refresh models")}>
          <button
            type="button"
            disabled={refreshingModels}
            onClick={onRefreshModels}
            className={`${refreshingModels ? 'ml-1' : 'ml-auto'} grid shrink-0 place-items-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 disabled:cursor-wait disabled:text-zinc-400 ${mobileSheet ? 'h-11 w-11' : 'h-7 w-7 rounded-md'}`}
            aria-label={refreshingModels ? L("正在刷新模型列表", "Refreshing models") : L("刷新模型列表", "Refresh models")}
          >
            <RefreshCw size={mobileSheet ? 15 : 12} className={refreshingModels ? 'animate-spin' : ''}/>
          </button>
        </HoverTooltip>
        {mobileSheet && (
          <button
            type="button"
            onClick={onClose}
            data-testid="composer-sheet-close"
            aria-label={L("关闭模型选择器", "Close model picker")}
            className="ml-1 grid h-11 w-11 shrink-0 place-items-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
          >
            <X size={18}/>
          </button>
        )}
      </div>
      <div className={`flex shrink-0 items-center gap-2 border-b border-zinc-100 ${mobileSheet ? 'px-3.5 py-2.5' : 'gap-1.5 px-2.5 py-2'}`}>
        <Search size={mobileSheet ? 15 : 13} className="shrink-0 text-zinc-400"/>
        <input
          autoFocus={resolvedAutoFocus}
          value={modelQuery}
          onChange={event => onModelQueryChange(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              if (modelQuery) onModelQueryChange('');
              else onClose();
            } else if (event.key === 'Enter') {
              event.preventDefault();
              if (visibleModels[0]) {
                onModelChange(visibleModels[0].id);
                onClose();
              } else if (canApplyCustomModel) {
                onModelChange(trimmedCustomModel);
                onClose();
              }
            }
          }}
          placeholder={allowCustomModel ? L("搜索列表或直接输入模型 ID 后回车", "Search list or enter custom model ID + Enter") : L("搜索名称或模型 ID", "Search name or model ID")}
          aria-label={L("搜索模型", "Search models")}
          data-testid="composer-model-search-input"
          spellCheck={false}
          className={`min-w-0 flex-1 rounded-lg border border-zinc-300 bg-white text-zinc-700 outline-none placeholder:text-zinc-400 focus:border-zinc-400 ${mobileSheet ? 'h-11 px-3 text-[16px]' : 'h-8 rounded-md px-2 text-[12px]'}`}
        />
        {modelQuery && (
          <button
            type="button"
            onClick={() => onModelQueryChange('')}
            aria-label={L("清空模型搜索", "Clear model search")}
            className={`grid shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 ${mobileSheet ? 'h-10 w-10' : 'h-6 w-6 rounded-md'}`}
          >
            <X size={mobileSheet ? 16 : 12}/>
          </button>
        )}
      </div>
      <ModelProbeWarningBanner
        warning={modelWarning}
        warningDetail={modelWarningDetail}
        usingCachedModels={models.length > 0}
        refreshing={refreshingModels}
        onRetry={onRefreshModels}
        mobileSheet={mobileSheet}
      />
      <div className={`overflow-y-auto overscroll-contain ${mobileSheet ? 'min-h-0 flex-1 space-y-0.5 p-2.5' : 'max-h-72 p-1.5'}`}>
        {canApplyCustomModel && (
          <div className="mb-1 flex flex-wrap items-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50/70 p-1.5">
            <button
              type="button"
              disabled={customMatchesActive}
              data-testid="composer-custom-model-apply"
              onClick={() => {
                onModelChange(trimmedCustomModel);
                onClose();
              }}
              className={`ui-press flex min-w-0 flex-1 items-center gap-2 rounded-lg text-left text-emerald-800 hover:bg-emerald-100/70 disabled:cursor-default disabled:opacity-75 ${mobileSheet ? 'min-h-[44px] px-2.5 py-2 text-body' : 'rounded-md px-1.5 py-1.5 text-xs'}`}
            >
              <TerminalIcon size={mobileSheet ? 14 : 12} className="shrink-0"/>
              <span className="min-w-0 flex-1 truncate font-mono">
                {customMatchesActive
                  ? L(`当前正在使用：${trimmedCustomModel}`, `Currently using: ${trimmedCustomModel}`)
                  : L(`使用自定义模型 ID：${trimmedCustomModel}`, `Use custom model ID: ${trimmedCustomModel}`)}
              </span>
            </button>
            {onSaveExtraModel && (
              <HoverTooltip content={L("使用该模型并加入当前 Agent 的额外模型列表，下次可直接从列表中选择", "Use this model and save it to this Agent's Extra Models for future selection")}>
                <button
                  type="button"
                  disabled={savingExtraModel}
                  data-testid="composer-custom-model-save-extra"
                  onClick={() => applyCustomAndSave(trimmedCustomModel)}
                  className={`ui-press inline-flex shrink-0 items-center gap-1 rounded-lg border border-emerald-200 bg-white font-medium text-emerald-800 hover:bg-emerald-50 disabled:opacity-50 ${mobileSheet ? 'h-10 px-3 text-body' : 'h-7 rounded-md px-2 text-[11px]'}`}
                >
                  {savingExtraModel ? <Spinner size={11}/> : <Plus size={11}/>}
                  <span>{L("加入额外模型", "Save Extra")}</span>
                </button>
              </HoverTooltip>
            )}
          </div>
        )}
        {activeCustomModel && activeModelId && (
          <div
            data-testid="composer-active-custom-model"
            className={`mb-1 flex flex-wrap items-center gap-2 rounded-xl border border-zinc-200/80 bg-zinc-50/80 text-zinc-700 ${mobileSheet ? 'min-h-[46px] px-3 py-2.5 text-body' : 'rounded-lg px-2.5 py-2 text-xs'}`}
          >
            <span className="flex w-5 shrink-0 items-center">
              {switchingModel && activeModelId === pendingModel
                ? <Spinner size={11} label={L("切换中", "Switching")} className="text-sky-600"/>
                : <Check size={mobileSheet ? 15 : 12}/>}
            </span>
            <span className="min-w-0 flex-1 truncate font-mono" title={activeModelDisplayId}>{activeModelDisplayId}</span>
            <span className="shrink-0 rounded bg-zinc-200/75 px-1.5 py-0.5 text-micro font-medium text-zinc-600">
              {activeModelAwaitingCatalog ? L("当前模型", "Current") : L("自定义", "Custom")}
            </span>
            {onSaveExtraModel && !activeModelAwaitingCatalog && (
              <HoverTooltip content={L("保存到当前 Agent 的额外模型列表", "Save to this Agent's Extra Models")}>
                <button
                  type="button"
                  disabled={savingExtraModel}
                  data-testid="composer-active-custom-model-save-extra"
                  onClick={() => { void onSaveExtraModel(activeModelId); }}
                  className={`ui-press inline-flex shrink-0 items-center gap-1 rounded-lg border border-zinc-200 bg-white font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 ${mobileSheet ? 'h-9 px-2.5 text-[12px]' : 'h-6 rounded px-1.5 text-micro'}`}
                >
                  {savingExtraModel ? <Spinner size={10}/> : <Plus size={10}/>}
                  <span>{L("加入额外模型", "Save Extra")}</span>
                </button>
              </HoverTooltip>
            )}
          </div>
        )}
        {visibleModels.map(model => {
          const isSelected = model.id === activeModelId;
          const isPendingRow = switchingModel && model.id === pendingModel;
          const displayId = getModelDisplayId(model);
          const showIdMeta = model.name !== displayId;
          return (
            <button
              key={model.id}
              type="button"
              disabled={isSelected}
              data-testid="composer-model-option"
              data-selected={isSelected ? 'true' : undefined}
              onClick={() => { onModelChange(model.id); onClose(); }}
              className={`ui-press flex w-full items-center text-left transition-colors ${
                mobileSheet
                  ? `min-h-[46px] rounded-xl px-3 py-2.5 text-[14px] ${isSelected ? 'bg-zinc-100 font-medium text-zinc-900' : 'text-zinc-800 active:bg-zinc-100'}`
                  : `rounded-lg px-2.5 py-2 text-xs text-zinc-700 hover:bg-zinc-100 disabled:opacity-60`
              }`}
            >
              <span className="flex w-5 shrink-0 items-center">
                {isPendingRow ? <Spinner size={mobileSheet ? 14 : 11} label={L("切换中", "Switching")} className="text-sky-600"/> : isSelected ? <Check size={mobileSheet ? 15 : 12}/> : null}
              </span>
              <ModelVendorLogo modelId={model.id} modelName={model.name} size={mobileSheet ? 15 : 14} className="mr-2 shrink-0"/>
              {mobileSheet ? (
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{model.name}</span>
                  {showIdMeta && !isPendingRow && (
                    <span className="mt-0.5 block truncate font-mono text-caption font-normal text-zinc-400" title={displayId}>{displayId}</span>
                  )}
                </span>
              ) : (
                <span className="min-w-0 flex-1 truncate">{model.name}</span>
              )}
              {isPendingRow
                ? <span className="ml-2 shrink-0 text-[11px] font-medium text-sky-600">{L("切换中…", "Switching…")}</span>
                : !mobileSheet && showIdMeta
                  ? <span className="ml-3 max-w-[48%] truncate font-mono text-[12px] text-zinc-400" title={displayId}>{displayId}</span>
                  : null}
            </button>
          );
        })}
        {activeModelAwaitingCatalog && !visibleModels.length && (
          <div className={`mx-1 my-1 flex items-center justify-center gap-2 rounded-xl px-3 py-4 text-center text-zinc-500 ${mobileSheet ? 'text-[13px]' : 'rounded-lg text-xs'}`}>
            <Spinner size={12} label={L("正在读取模型列表", "Loading models")} className="text-zinc-400"/>
            <span>{L("正在后台读取可选模型列表…", "Loading available models in background…")}</span>
          </div>
        )}
        {!visibleModels.length && !canApplyCustomModel && !activeCustomModel && (
          (!hasModelWarning || Boolean(trimmedCustomModel) || (refreshingModels && effectiveEngine !== 'herder') || allowCustomModel) && (
            <div className={`mx-1 my-1 rounded-xl px-3 py-6 text-center ${mobileSheet ? 'text-[13px] leading-5' : 'rounded-lg py-5 text-xs'} ${modelReadiness.kind === 'blocked' ? 'bg-red-50 text-red-700' : 'text-zinc-500'}`}>
              {trimmedCustomModel
                ? L("没有匹配的模型", "No matching models")
                : refreshingModels && effectiveEngine !== 'herder'
                  ? L("正在读取可切换的模型列表…", "Loading available models…")
                  : hasModelWarning
                    ? L("仍可在上方直接输入自定义模型 ID", "You can still enter a custom model ID above")
                    : effectiveEngine === 'herder'
                      ? L("Herdr 模式下跳过 ACP 模型探测；可直接在上方输入任意模型 ID，或在 Agent 设置中补充额外模型", "ACP probe skipped in Herdr mode; enter any model ID above or configure Extra Models in Agent Settings")
                      : modelReadiness.kind === 'ready'
                        ? (allowCustomModel
                            ? L("Agent 未提供可切换模型；可直接在上方输入任意模型 ID，或在 Agent 设置中补充额外模型", "No switchable models from Agent. Enter any model ID above or add Extra Models in Settings.")
                            : L("Agent 未提供可切换模型", "No switchable models from Agent"))
                        : modelReadiness.reason}
            </div>
          )
        )}
      </div>
    </div>
  );
}

/**
 * Resolves the concrete reasoning effort display state for Composer without ever inventing a virtual
 * default placeholder option:
 * - Uses `pendingReasoningEffort` or explicit `currentReasoningEffort` when present;
 * - When `reasoningEfforts` has real options but neither explicit value is set, directly pre-selects
 *   a concrete option (preferring medium/auto/standard/normal if offered, else the first real option);
 * - When no concrete option exists and the catalog is not loading/switching, hides the reasoning control.
 */
export function resolveComposerReasoningState(input: {
  reasoningEfforts: readonly AgentModel[];
  currentReasoningEffort?: string;
  pendingReasoningEffort?: string;
  switchingReasoningEffort: boolean;
  liveReasoningSwitchDisabled: boolean;
  refreshingModels: boolean;
}): {
  activeReasoningId: string | undefined;
  activeReasoningLabel: string;
  pendingReasoningName: string | undefined;
  reasoningCatalogLoading: boolean;
  showReasoningControl: boolean;
} {
  const {
    reasoningEfforts,
    currentReasoningEffort,
    pendingReasoningEffort,
    switchingReasoningEffort,
    liveReasoningSwitchDisabled,
    refreshingModels
  } = input;
  const trimmedPending = pendingReasoningEffort?.trim() || undefined;
  const trimmedCurrent = currentReasoningEffort?.trim() || undefined;
  const hasCatalogEfforts = reasoningEfforts.length > 0;
  const reasoningCatalogLoading = !switchingReasoningEffort
    && !liveReasoningSwitchDisabled
    && refreshingModels
    && !hasCatalogEfforts
    && !trimmedCurrent;
  // 仅当存在真实候选档位（或正在切换）且未禁用实时切换时才保留/展示思考深度；
  // 模型不支持思考深度（reasoningEfforts 为空）时立即隐藏，绝不残留旧深度值。
  const effectivePending = !liveReasoningSwitchDisabled && (switchingReasoningEffort || hasCatalogEfforts)
    ? (trimmedPending && (!hasCatalogEfforts || reasoningEfforts.some(item => item.id === trimmedPending)) ? trimmedPending : undefined)
    : undefined;
  const effectiveCurrent = !liveReasoningSwitchDisabled && hasCatalogEfforts
    ? (trimmedCurrent && reasoningEfforts.some(item => item.id === trimmedCurrent) ? trimmedCurrent : undefined)
    : undefined;
  const concreteFallback = !liveReasoningSwitchDisabled && !effectivePending && !effectiveCurrent && hasCatalogEfforts
    ? (reasoningEfforts.find(item => /^(?:medium|auto|default|normal|standard)$/i.test(item.id.trim())) ?? reasoningEfforts[0])
    : undefined;
  const activeReasoningId = effectivePending ?? effectiveCurrent ?? concreteFallback?.id;
  const activeReasoningLabel = activeReasoningId
    ? (reasoningEfforts.find(item => item.id === activeReasoningId)?.name || activeReasoningId)
    : '';
  const pendingReasoningName = effectivePending
    ? (reasoningEfforts.find(item => item.id === effectivePending)?.name || effectivePending)
    : undefined;
  const showReasoningControl = Boolean(
    !liveReasoningSwitchDisabled
    && (activeReasoningId || hasCatalogEfforts || switchingReasoningEffort)
  );
  return {
    activeReasoningId,
    activeReasoningLabel,
    pendingReasoningName,
    reasoningCatalogLoading,
    showReasoningControl
  };
}

export function Composer({ sessionId, sshHost, state, value, references, quotedText, onClearQuote, aboveSlot, contextSlot, hasContext = false, paperQuote, onClearPaperQuote, sending, sendingMode, sendingLabel, mode, queuedTasks, cancellingTaskId, steeringTaskId, editingTaskId, skills, models, reasoningEfforts, currentModel, currentReasoningEffort, modelWarning, modelWarningDetail, advertisedCommands, builtinCommands = [], modelReadiness, switchingModel, switchingReasoningEffort, pendingModel, pendingReasoningEffort, modelJustSwitched = false, reasoningJustSwitched = false, refreshingModels, editorRef: externalEditorRef, draft, embedded = false, showAgentSelector = false, alwaysShowPhoneChips = false, placeholder, sendLabel: sendLabelOverride, lockedTarget, agents, currentAgentId, onAgentChange, switchingAgent = false, pendingAgentId, agentJustSwitched = false, engine, onEngineChange, herderAvailable = true, engineCapabilities, engineTranscriptSource, orchestratorMode, onOrchestratorModeChange, switchingOrchestrator = false, allowCustomModel = false, onSaveExtraModel, savingExtraModel = false, workspace, onWorkspaceChange, workspaceSuggestion, workspaceOptions, homeDirectory, directoryPickerAvailable, pickingDirectory, onPickDirectory, onAttachFile, onUploadingChange, aiContext, systemPrompt, onSystemPromptChange, outputPlugins, outputPluginRegistry = defaultOutputPluginRegistry, outputPluginsScope, outputPluginsScopeName, larkBound = false, switchingOutputPluginId, outputPluginsJustSwitched = false, onSetOutputPlugin, onResetAllOutputPlugins, onOpenOutputPluginsCenter, askUserQuestionEnabled, askUserQuestionOverride, switchingAskUserQuestion = false, askUserQuestionJustSwitched = false, onToggleAskUserQuestion, phoneKeyboardOpen = false, voiceEnabled = false, voiceOpen = false, voiceSpeaking = false, onToggleVoice, initialPanel, onChange, onReferencesChange, onModeChange, onSubmit, onInterrupt, onCancelQueued, onSteerQueued, onEditQueued, onModelChange, onReasoningEffortChange, onRefreshModels }: {
  sessionId: string; sshHost?: string; state: string; value: string; references: ComposerReference[]; quotedText?: string; onClearQuote?(): void; /** 多段引用构造器 + @事项胶囊（结构化插槽）。 */ contextSlot?: ReactNode; /** 浮在输入框正上方的轻量入口（如决策收件箱胶囊），不占布局高度。 */ aboveSlot?: ReactNode; /** 结构化插槽里已有内容：允许正文为空直接发送。 */ hasContext?: boolean; paperQuote?: PaperQuotePayload; onClearPaperQuote?(): void; sending: boolean; sendingMode?: SendMode; /** 草稿态提交中的按钮文案（如「创建中…」「上传附件…」「发送中…」）。 */ sendingLabel?: string; mode: SendMode; queuedTasks: QueuedTask[]; cancellingTaskId?: string; steeringTaskId?: string; editingTaskId?: string;
  // 输入框由 CodeMirror 承载（Markdown 实时编辑）；光标位置由编辑器回报，用于 / 命令查询。
  skills: SkillReference[]; models: AgentModel[]; reasoningEfforts: AgentModel[]; currentModel?: string; currentReasoningEffort?: string; modelWarning?: string; modelWarningDetail?: string; context?: ContextStats; sessionUsage?: SessionUsageDetail; liveTps?: LiveStreamTpsResult; advertisedCommands: Array<{ name: string; description: string }>; builtinCommands?: Array<{ name: string; description: string }>; modelReadiness: ModelReadiness; switchingModel: boolean; switchingReasoningEffort: boolean; pendingModel?: string; pendingReasoningEffort?: string; modelJustSwitched?: boolean; reasoningJustSwitched?: boolean; refreshingModels: boolean;
  /** 分屏时父级需要精确聚焦本 pane 的输入框（不能再用 document.querySelector）。 */
  editorRef?: RefObject<ComposerEditorHandle | null>;
  /** 草稿态：尚未创建会话。显示 Agent / 工作目录选择，隐藏排队 / 中断等会话内控件。 */
  draft?: boolean;
  /** 嵌入侧边抽屉/管家页时省去外层全屏左右大留白。 */
  embedded?: boolean;
  /** 在非 draft 嵌入场景（如看板管家）下显式展示 Agent 选择器，实现 Agent → 模型 → 思考深度三级级联。 */
  showAgentSelector?: boolean;
  /** 移动端 Phone Shell 下常驻展示 Agent / 模型 / 思考深度快捷胶囊（用于独立管家配置页）。 */
  alwaysShowPhoneChips?: boolean;
  /** 覆盖输入框的占位文案（主会话：「跟团子说说要做什么…」）。 */
  placeholder?: ReactNode;
  /** 覆盖发送按钮的无障碍名称。 */
  sendLabel?: string;
  /** 草稿态下把 Agent / 目录 / 模型 / 思考深度几枚 chip 换成一枚锁定标签（首页「交给小猫」）。 */
  lockedTarget?: ReactNode;
  agents?: ReadonlyArray<Partial<Agent> & Pick<Agent, 'id' | 'name'>>;
  currentAgentId?: string;
  onAgentChange?(id: string): void;
  /** 非草稿态切换 Agent 时的切换中微反馈状态。 */
  switchingAgent?: boolean;
  pendingAgentId?: string;
  agentJustSwitched?: boolean;
  /** 当前选择的执行引擎（草稿态可切换，会话态锁定）。 */
  engine?: ExecutionEngineId;
  onEngineChange?(engine: ExecutionEngineId): void;
  /** 本机是否已安装或可连通 Herdr（未安装时在引擎菜单显示轻量提示，选中后由草稿页引导一键安装）。 */
  herderAvailable?: boolean;
  /** 会话态能力矩阵：驱动模型/思考深度运行中热切等优雅降级。 */
  engineCapabilities?: EngineCapabilities;
  /** Herdr JSONL 旁路读面来源（用于会话输入框右上角锁定引擎徽标与悬停说明）。 */
  engineTranscriptSource?: string;
  /** 会话级或新会话草稿态 SuperAgent 编排模式（off / on / once）。 */
  orchestratorMode?: SessionOrchestratorMode;
  onOrchestratorModeChange?(mode: SessionOrchestratorMode): void;
  /** 已有会话切换 SuperAgent 模式请求进行中。 */
  switchingOrchestrator?: boolean;
  /** 允许在模型搜索框直接输入并应用自定义模型 ID（支持 ACPX、Herdr 等全引擎）。 */
  allowCustomModel?: boolean;
  /** 可选：将自定义模型 ID 顺手保存到当前 Agent 的 `extraModels` 列表中。 */
  onSaveExtraModel?(modelId: string): Promise<void> | void;
  savingExtraModel?: boolean;
  workspace?: string;
  onWorkspaceChange?(value: string): void;
  workspaceSuggestion?: string;
  /** 用户主目录；工作区 chip 对它显示「主目录」而不是用户名。 */
  homeDirectory?: string;
  /** 已知工作区（历史会话的 cwd）；草稿态的「工作目录」下拉用它。 */
  workspaceOptions?: string[];
  directoryPickerAvailable?: boolean;
  pickingDirectory?: boolean;
  onPickDirectory?(): void;
  /** 草稿态没有 sessionId：文件先交给上层暂存，返回一枚引用 chip 展示。 */
  onAttachFile?(file: File | Blob, options?: { signal?: AbortSignal }): Promise<ComposerReference | void>;
  /** 附件上传中状态变化通知，供父级同步拦截多段引用快捷提交等旁路。 */
  onUploadingChange?(uploading: boolean): void;
  /** 供全站 AI 润色/帮写使用的会话或草稿上下文。 */
  aiContext?: LlmAssistContext | (() => LlmAssistContext);
  /** 草稿态可选的系统提示词，创建会话时一并传入。 */
  systemPrompt?: string;
  onSystemPromptChange?(value: string): void;
  /** 当前会话（或新建草稿）可用的全部纯 XML 交互插件列表及其状态。 */
  outputPlugins?: ComposerOutputPluginItem[];
  /** 用于在输入框队列条中识别内置与本地声明式交互卡片响应并展示友好摘要。 */
  outputPluginRegistry?: OutputPluginRegistry;
  /** 顶栏左上角交互插件 Popover 的作用范围：区分当前会话、新建草稿、首页主会话，避免与全局默认混淆。 */
  outputPluginsScope?: 'session' | 'draft' | 'companion';
  /** 可选作用域名称（如主会话小猫名）。 */
  outputPluginsScopeName?: string;
  /** 当前会话是否已绑定飞书（来源为飞书、已托管或绑定飞书群/私聊），用于提示仅 Web 插件在飞书通道不可用。 */
  larkBound?: boolean;
  switchingOutputPluginId?: string;
  outputPluginsJustSwitched?: boolean;
  /** 为单个插件设置本会话覆写（boolean = 显式覆写，null = 恢复跟随全局默认）。 */
  onSetOutputPlugin?(pluginId: string, enabled: boolean | null): void;
  /** 将本会话/草稿全部插件覆写清空，统一恢复跟随全局默认。 */
  onResetAllOutputPlugins?(): void;
  /** 从插件快捷面板直达设置页「交互插件中心」。 */
  onOpenOutputPluginsCenter?(): void;
  /** 向后兼容旧单插件 props（未传 `outputPlugins` 时自动合成为单个插件项）。 */
  askUserQuestionEnabled?: boolean;
  askUserQuestionOverride?: boolean | null;
  switchingAskUserQuestion?: boolean;
  askUserQuestionJustSwitched?: boolean;
  onToggleAskUserQuestion?(): void;
  /** Phone Shell keyboard state (controls on-focus chip strip & collapses redundant bottom safe-area). */
  phoneKeyboardOpen?: boolean;
  voiceEnabled?: boolean;
  voiceOpen?: boolean;
  voiceSpeaking?: boolean;
  onToggleVoice?(): void;
  /** 仅用于测试或外部受控场景预展开指定输入设置面板。 */
  initialPanel?: ComposerPanel;
  onChange(value: string): void; onReferencesChange(value: ComposerReference[] | ((current: ComposerReference[]) => ComposerReference[])): void; onModeChange(mode: SendMode): void; onSubmit(value: string): void; onInterrupt(): void; onCancelQueued(taskId: string): void; onSteerQueued(taskId: string): void; onEditQueued(task: Task): void; onModelChange(model: string): void; onReasoningEffortChange(reasoningEffort: string): void; onRefreshModels(): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const isPhoneShell = useActiveShellMode() === 'phone';
  const [phoneFocused, setPhoneFocused] = useState(false);
  const [panel, setPanel] = useState<ComposerPanel>(initialPanel);
  const systemPromptTokens = useApproxTokens(systemPrompt ?? '', locale, { loadTokenizer: panel === 'systemPrompt' });
  const paperReadingAllowed = usePaperReadingAllowed();
  const [modelQuery, setModelQuery] = useState('');
  const [uploadError, setUploadError] = useState<string>();
  const [uploading, setUploading] = useState<PendingUpload[]>([]);
  const uploadSeqRef = useRef(0);
  const activeUploadsRef = useRef<Map<string, AbortController>>(new Map());
  const hasPendingUploads = uploading.length > 0;
  const abortAllUploads = useCallback(() => {
    const controllers = [...activeUploadsRef.current.values()];
    activeUploadsRef.current.clear();
    for (const controller of controllers) {
      controller.abort();
    }
    setUploading(current => (current.length ? [] : current));
  }, []);
  const cancelUpload = useCallback((id: string) => {
    const controller = activeUploadsRef.current.get(id);
    if (controller) {
      activeUploadsRef.current.delete(id);
      controller.abort();
    }
    setUploading(current => (current.some(item => item.id === id) ? current.filter(item => item.id !== id) : current));
  }, []);
  useEffect(() => {
    return () => {
      abortAllUploads();
      setUploadError(undefined);
    };
  }, [sessionId, abortAllUploads]);
  const onUploadingChangeRef = useRef(onUploadingChange);
  onUploadingChangeRef.current = onUploadingChange;
  useEffect(() => {
    onUploadingChangeRef.current?.(hasPendingUploads);
  }, [hasPendingUploads]);
  useEffect(() => () => {
    onUploadingChangeRef.current?.(false);
  }, []);
  const [modeOpen, setModeOpen] = useState(false);
  const [submitEpoch, setSubmitEpoch] = useState(0);
  const [aiUndo, setAiUndo] = useState<{
    canUndo: boolean;
    undoDepth: number;
    lastLabel?: string;
    undoing: boolean;
    undo: () => void;
    clearUndo: () => void;
  }>();
  const composerFlash = useAiFlash();
  const systemPromptFlash = useAiFlash();
  const handleAiUndoState = useCallback((next: {
    canUndo: boolean;
    undoDepth: number;
    lastLabel?: string;
    undoing: boolean;
    undo: () => void;
    clearUndo: () => void;
  }) => {
    setAiUndo(next);
  }, []);
  // 工作目录下拉里直接就能输入路径，不需要额外的「输入路径」模式；wsDraft 是那一格的编辑值。
  const [wsDraft, setWsDraft] = useState('');
  const workspacePath = workspace || workspaceSuggestion || '';
  const workspaceLabel = displayWorkspaceLabel(workspacePath, homeDirectory, locale);
  const showAgentControl = Boolean(draft || (showAgentSelector && onAgentChange));
  const activeAgentId = pendingAgentId ?? currentAgentId;
  const currentAgent = (agents ?? []).find(agent => agent.id === activeAgentId);
  const pendingAgent = pendingAgentId ? (agents ?? []).find(agent => agent.id === pendingAgentId) : undefined;
  const agentDisplay = switchingAgent
    ? (pendingAgent?.name ? L(`切换至 ${pendingAgent.name}…`, `Switching to ${pendingAgent.name}…`) : L("切换 Agent…", "Switching Agent…"))
    : (currentAgent?.name ?? L("选择 Agent", "Select Agent"));
  const agentTitle = switchingAgent
    ? (pendingAgent?.name ? L(`正在切换至 ${pendingAgent.name}…`, `Switching to ${pendingAgent.name}…`) : L("正在切换 Agent…", "Switching Agent…"))
    : (currentAgent?.name ?? L("选择 Agent", "Select Agent"));
  const agentChipState = switchingAgent ? 'switching' : agentJustSwitched ? 'saved' : 'idle';
  const editor = useRef<ComposerEditorHandle>(null);
  // 编辑器文档的「有无正文」由 ProseMirror 同步回报；不能只靠 200ms 防抖后的 value，
  // 否则刚打完字就按 Enter/点发送时按钮还是 disabled。
  const [editorHasContent, setEditorHasContent] = useState(() => value.trim().length > 0);
  // 输入法组合态由编辑器上的 composition 事件驱动，键盘处理读同一份状态。
  const [compositionGuard] = useState(createCompositionGuard);
  const sendShortcut = useComposerSendShortcut();
  const mac = isMac();
  const modKeyLabelText = modKeyLabel(mac ? 'mac' : 'windows');
  const globalEditorMode = useComposerEditorMode();
  const [editorModeOverride, setEditorModeOverride] = useState<ComposerEditorMode | undefined>(undefined);
  useEffect(() => { setEditorModeOverride(undefined); }, [globalEditorMode]);
  const desiredEditorMode: ComposerEditorMode = editorModeOverride ?? globalEditorMode;
  const [renderedEditorMode, setRenderedEditorMode] = useState<ComposerEditorMode>(desiredEditorMode);
  const editorMode: ComposerEditorMode = renderedEditorMode;
  const latestModeSyncRef = useRef({ value, onChange, desiredEditorMode, renderedEditorMode });
  latestModeSyncRef.current = { value, onChange, desiredEditorMode, renderedEditorMode };

  const applyPendingEditorModeSwitch = useCallback((shouldFocus = false) => {
    const current = latestModeSyncRef.current;
    if (current.desiredEditorMode === current.renderedEditorMode) return;
    if (compositionGuard.composing) return;
    // 切换挂载编辑器前先同步 flush 富文本防抖中草稿，确保不丢字。
    const liveValue = composerSubmitValue(editor.current?.getValue(), current.value);
    if (liveValue !== current.value) current.onChange(liveValue);
    setRenderedEditorMode(current.desiredEditorMode);
    if (shouldFocus) requestAnimationFrame(() => editor.current?.focus());
  }, [compositionGuard]);

  useEffect(() => {
    applyPendingEditorModeSwitch(false);
  }, [desiredEditorMode, renderedEditorMode, applyPendingEditorModeSwitch]);

  const toggleEditorMode = () => {
    const next: ComposerEditorMode = desiredEditorMode === 'plain' ? 'rich' : 'plain';
    setEditorModeOverride(next === globalEditorMode ? undefined : next);
    if (compositionGuard.composing) return;
    const liveValue = composerSubmitValue(editor.current?.getValue(), value);
    if (liveValue !== value) onChange(liveValue);
    setRenderedEditorMode(next);
    if (!isTouchOrMobileViewport()) {
      requestAnimationFrame(() => editor.current?.focus());
    }
  };
  // 光标前当前文本块的纯文本。Milkdown 的文档位置与 Markdown 字符串偏移不是一回事，
  // 所以 / 查询只看光标前这段纯文本，替换动作也交给编辑器按文档位置做。
  const [beforeCaret, setBeforeCaret] = useState(value);
  const cardRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!isPhoneShell || phoneKeyboardOpen || !phoneFocused || typeof document === 'undefined') return;
    if (!cardRef.current?.contains(document.activeElement)) {
      setPhoneFocused(false);
    }
  }, [isPhoneShell, phoneFocused, phoneKeyboardOpen]);
  const popover = useRef<HTMLDivElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const [pluginsPopoverPlacement, setPluginsPopoverPlacement] = useState<ComposerPopoverPlacement>({ direction: 'up' });
  const [superagentPopoverPlacement, setSuperagentPopoverPlacement] = useState<ComposerPopoverPlacement>({ direction: 'up' });
  const isMobileViewport = useIsMobileViewport();
  const useMobileSheet = isMobileViewport && Boolean(panel);
  const mobileSheetOverlayStyle = useVisualViewportOverlayStyle(useMobileSheet);
  const dismissEditorKeyboard = useCallback(() => {
    editor.current?.blur();
    blurActiveEditableElement();
  }, []);
  const handleTriggerPointerDown = useCallback(() => {
    if (isTouchOrMobileViewport()) dismissEditorKeyboard();
  }, [dismissEditorKeyboard]);
  const toggleComposerPanel = useCallback((target: Exclude<ComposerPanel, undefined>, beforeOpen?: () => void) => {
    setPanel(current => {
      if (current === target) return undefined;
      dismissEditorKeyboard();
      beforeOpen?.();
      return target;
    });
  }, [dismissEditorKeyboard]);
  useDismissComposerPanel(popover, panel, setPanel, !useMobileSheet);
  useEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    setPanel(undefined);
  }, { target: () => window, capture: true, enable: useMobileSheet });
  // 每次打开模型级联选择器或「工作目录」都从空搜索词开始；关掉面板时也清掉，避免下次打开还带着上次的过滤。
  useEffect(() => { if (panel !== 'models' && panel !== 'agent' && panel !== 'reasoning') setModelQuery(''); }, [panel]);
  useEffect(() => { if (panel !== 'workspace') setWsDraft(''); }, [panel]);
  useLayoutEffect(() => {
    if (panel !== 'plugins' && panel !== 'superagent') return;
    const updatePlacement = () => {
      const rect = cardRef.current?.getBoundingClientRect();
      if (!rect) return;
      if (panel === 'plugins') {
        setPluginsPopoverPlacement(resolveTopLeftPopoverPlacement({
          cardTop: rect.top,
          viewportHeight: window.innerHeight
        }));
      } else {
        setSuperagentPopoverPlacement(resolveTopLeftPopoverPlacement({
          cardTop: rect.top,
          viewportHeight: window.innerHeight,
          minUpSpace: 230,
          maxCap: 340
        }));
      }
    };
    updatePlacement();
    window.addEventListener('resize', updatePlacement);
    window.addEventListener('scroll', updatePlacement, true);
    return () => {
      window.removeEventListener('resize', updatePlacement);
      window.removeEventListener('scroll', updatePlacement, true);
    };
  }, [panel]);
  const busy = ['starting', 'thinking', 'running_tool', 'waiting_for_permission', 'interrupting'].includes(state);
  const interruptingSend = !draft && sending && sendingMode === 'interrupt';
  const draftSubmitting = Boolean(draft && sending);
  useEffect(() => {
    if (draftSubmitting) setPanel(undefined);
  }, [draftSubmitting]);
  // 只有 blocked（正在切换模型）才拦发送；模型列表还在加载或加载失败都不影响
  // 用当前模型发消息，详见 getModelReadiness。
  const hasSendablePayload = (hasText: boolean) =>
    hasText || hasContext || references.length > 0 || Boolean(paperQuote);
  const hasComposerText = editorHasContent || value.trim().length > 0;
  const hasSendableContent = hasSendablePayload(hasComposerText);
  const canSubmitWith = (hasText: boolean) =>
    modelReadiness.kind !== 'blocked'
    && !hasPendingUploads
    && hasSendablePayload(hasText)
    && !sending
    && (draft ? Boolean(currentAgentId) : !['starting', 'interrupting', 'stopped', 'failed'].includes(state));
  const canSendValue = (candidate: string) => canSubmitWith(candidate.trim().length > 0);
  const canSend = canSubmitWith(hasComposerText);
  const showSendModeToggle = !draft && busy && hasSendableContent && !interruptingSend;
  const showInterruptButton = !draft && busy && !hasSendableContent;
  useEffect(() => {
    if (!showSendModeToggle && modeOpen) setModeOpen(false);
  }, [showSendModeToggle, modeOpen]);
  const activeModelId = pendingModel ?? currentModel;
  const activeModelDisplayId = activeModelId ? formatModelDisplayId(activeModelId) : undefined;
  const modelLabel = modelReadiness.kind === 'ready' ? activeModelDisplayId || L("默认模型", "Model") : modelReadiness.label;
  // 底栏优先展示模型的全名（如「Claude Opus 5.5」），拿不到目录时才退回可读 displayId；
  // 完整可读 id 放 title，反代前缀再长也不会把熟悉的名字截掉。
  const modelName = models.find(item => item.id === activeModelId)?.name;
  const triggerModelName = modelName?.replace(/\s*(?:\(recommended\)|（推荐）)\s*$/i, '').trim() || modelName;
  const pendingModelName = pendingModel
    ? (models.find(item => item.id === pendingModel)?.name || formatModelDisplayId(pendingModel))
    : undefined;
  const liveModelSwitchDisabled = !draft && engineCapabilities?.liveModelSwitch === false;
  const liveReasoningSwitchDisabled = !draft && engineCapabilities?.liveReasoningSwitch === false;
  // 已有当前模型（如会话已保存的 session.model 或缓存默认模型）时绝不在触发器上闪 loading；
  // 仅当既没有当前模型又没有目录且正在拉取时，才展示轻量读取态，后台 SWR 静默刷新列表。
  const modelCatalogLoading = !switchingModel && !liveModelSwitchDisabled && !activeModelId && (modelReadiness.kind === 'loading' || (refreshingModels && models.length === 0));
  const modelDisplay = switchingModel
    ? (pendingModelName ? L(`切换至 ${pendingModelName}…`, `Switching to ${pendingModelName}…`) : L("模型切换中…", "Switching model…"))
    : (triggerModelName || activeModelDisplayId)
      ? (triggerModelName || activeModelDisplayId!)
      : modelReadiness.kind === 'ready'
        ? modelLabel
        : modelReadiness.kind === 'loading'
          ? L("模型加载中…", "Loading…")
          : modelReadiness.label;
  const modelCompactDisplay = switchingModel
    ? (pendingModelName ? `${pendingModelName}…` : L("切换中…", "Switching…"))
    : modelCatalogLoading
      ? L("模型…", "Models…")
      : modelDisplay;
  const modelTitle = switchingModel
    ? (pendingModelName ? L(`正在切换至 ${pendingModelName}…`, `Switching to ${pendingModelName}…`) : (modelReadiness.kind === 'ready' ? L("正在切换模型…", "Switching model…") : modelReadiness.reason))
    : (activeModelDisplayId || modelReadiness.kind === 'ready')
      ? (activeModelDisplayId ? (modelName && modelName !== activeModelDisplayId ? `${modelName} · ${activeModelDisplayId}` : activeModelDisplayId) : L("默认模型", "Default Model"))
      : modelReadiness.reason;
  const {
    activeReasoningId,
    activeReasoningLabel,
    pendingReasoningName,
    reasoningCatalogLoading,
    showReasoningControl
  } = resolveComposerReasoningState({
    reasoningEfforts,
    currentReasoningEffort,
    pendingReasoningEffort,
    switchingReasoningEffort,
    liveReasoningSwitchDisabled,
    refreshingModels
  });
  const reasoningDisplay = activeReasoningLabel;
  const reasoningTriggerDisplay = switchingReasoningEffort
    ? (pendingReasoningName ? `${pendingReasoningName}…` : L("切换中…", "Switching…"))
    : reasoningCatalogLoading
      ? L("读取中…", "Loading…")
      : reasoningDisplay;
  const reasoningTitle = switchingReasoningEffort
    ? L(`正在切换思考深度至 ${pendingReasoningName ?? '目标深度'}…`, `Switching reasoning effort to ${pendingReasoningName ?? 'target'}…`)
    : reasoningCatalogLoading
      ? L("正在读取可选思考深度…", "Loading reasoning efforts…")
      : L(`思考深度：${reasoningDisplay}`, `Reasoning: ${reasoningDisplay}`);
  const modelChipState = switchingModel ? 'switching' : modelCatalogLoading ? 'loading' : modelJustSwitched ? 'saved' : 'idle';
  const hasModelWarning = Boolean(modelWarning?.trim() || modelWarningDetail?.trim());
  const modelWarningTooltip = L(
    '模型探测失败，点击查看原因或重试',
    'Model probe failed — click for details or retry'
  );
  const reasoningChipState = switchingReasoningEffort ? 'switching' : reasoningCatalogLoading ? 'loading' : reasoningJustSwitched ? 'saved' : 'idle';
  const effectiveOutputPlugins = useMemo<ComposerOutputPluginItem[]>(() => {
    if (outputPlugins && outputPlugins.length > 0) return outputPlugins;
    if (onToggleAskUserQuestion) {
      const enabled = Boolean(askUserQuestionEnabled);
      const override = typeof askUserQuestionOverride === 'boolean' ? askUserQuestionOverride : null;
      return [{
        id: BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
        name: L("询问卡片（AskUserQuestion）", "Question Card (AskUserQuestion)"),
        description: L("需要确认或决策时在回答末尾呈现交互选项卡片", "Render an interactive option card at the end of a reply when decisions are needed"),
        icon: 'message-circle-question',
        tagName: ASK_USER_QUESTION_XML_TAG,
        builtin: true,
        enabled,
        globalEnabled: override === null ? enabled : !override,
        override
      }];
    }
    return [];
  }, [outputPlugins, onToggleAskUserQuestion, askUserQuestionEnabled, askUserQuestionOverride]);
  const enabledPluginCount = effectiveOutputPlugins.filter(item => item.enabled).length;
  const overriddenPluginCount = effectiveOutputPlugins.filter(item => item.override !== null).length;
  const pluginsJustSwitched = outputPluginsJustSwitched || askUserQuestionJustSwitched;
  const pluginsBusy = Boolean(switchingOutputPluginId) || switchingAskUserQuestion;
  const effectivePluginsScope = outputPluginsScope ?? (draft ? 'draft' : 'session');
  const pluginsPopoverTitle = effectivePluginsScope === 'draft'
    ? L("新会话 · 交互插件", "New Session · Output Plugins")
    : effectivePluginsScope === 'companion'
      ? L("主会话 · 交互插件", "Main Session · Output Plugins")
      : L("当前会话 · 交互插件", "Session · Output Plugins");
  const pluginsScopeBannerText = effectivePluginsScope === 'draft'
    ? L("仅对即将创建的会话生效，不影响全局默认与其他会话；关闭的插件不注入 XML 协议，零 Token 消耗", "Applies only to the new session without changing global defaults; disabled plugins inject zero XML tokens")
    : effectivePluginsScope === 'companion'
      ? L(`仅对主会话${outputPluginsScopeName ? `（${outputPluginsScopeName}）` : ''}生效，不影响全局默认与其他会话；关闭的插件不注入 XML 协议，零 Token 消耗`, `Applies only to the main session${outputPluginsScopeName ? ` (${outputPluginsScopeName})` : ''}; disabled plugins inject zero XML tokens`)
      : L("仅对当前会话生效，不影响全局默认与其他会话；关闭的插件不注入 XML 协议，零 Token 消耗", "Applies only to this session without changing global defaults; disabled plugins inject zero XML tokens");
  const pluginsTriggerTooltip = effectiveOutputPlugins.length === 0
    ? L("交互插件", "Output Plugins")
    : effectivePluginsScope === 'draft'
      ? L(`交互插件：新会话已启用 ${enabledPluginCount} / ${effectiveOutputPlugins.length}${overriddenPluginCount ? `（含 ${overriddenPluginCount} 项自定义）` : ''}`, `Output Plugins: ${enabledPluginCount}/${effectiveOutputPlugins.length} enabled${overriddenPluginCount ? ` (${overriddenPluginCount} custom)` : ''}`)
      : effectivePluginsScope === 'companion'
        ? L(`交互插件：主会话已启用 ${enabledPluginCount} / ${effectiveOutputPlugins.length}${overriddenPluginCount ? `（含 ${overriddenPluginCount} 项独立覆写）` : ' · 跟随全局'}`, `Output Plugins (Main): ${enabledPluginCount}/${effectiveOutputPlugins.length} enabled${overriddenPluginCount ? ` (${overriddenPluginCount} overridden)` : ' · Global'}`)
        : L(`交互插件：本会话已启用 ${enabledPluginCount} / ${effectiveOutputPlugins.length}${overriddenPluginCount ? `（含 ${overriddenPluginCount} 项独立覆写）` : ' · 跟随全局'}`, `Output Plugins: ${enabledPluginCount}/${effectiveOutputPlugins.length} enabled${overriddenPluginCount ? ` (${overriddenPluginCount} overridden)` : ' · Global'}`);
  const handlePluginToggle = (plugin: ComposerOutputPluginItem, nextEnabled: boolean) => {
    if (onSetOutputPlugin) {
      onSetOutputPlugin(plugin.id, nextEnabled);
      return;
    }
    if (plugin.id === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID && onToggleAskUserQuestion) {
      onToggleAskUserQuestion();
    }
  };
  const uploadingSendBlockedReason = L(
    "附件上传中，完成后可发送",
    "Uploading attachments — wait until finished to send"
  );
  const sendBlockedReason = modelReadiness.kind === 'blocked' && !lockedTarget
    ? modelReadiness.reason
    : hasPendingUploads
      ? uploadingSendBlockedReason
      : undefined;
  const sendLabel = sendBlockedReason ?? sendLabelOverride ?? (draft ? L("创建会话并发送", "Create & Send") : L("发送消息", "Send Message"));
  const sendTooltip = sendBlockedReason
    ?? (sendShortcut === 'mod-enter'
      ? L(`${sendLabel}（${modKeyLabelText}+Enter 发送，Enter 换行）`, `${sendLabel} (${modKeyLabelText}+Enter to send, Enter for newline)`)
      : sendShortcut === 'button-only'
        ? L(`${sendLabel}（仅点击发送，已禁用快捷键发送）`, `${sendLabel} (Click to send, keyboard shortcut disabled)`)
        : L(`${sendLabel}（Enter 发送，Shift+Enter 换行）`, `${sendLabel} (Enter to send, Shift+Enter for newline)`));
  const query = slashQuery(beforeCaret, beforeCaret.length);
  const commands = useMemo(() => {
    // ACP command updates vary by Agent: Codex advertises /plan, Claude advertises /fast.
    // Only offer Agent commands when the active Agent actually reports them; platform builtin
    // commands (such as /btw) are merged in front and deduplicated by name.
    const seen = new Set<string>();
    const list: ComposerCommand[] = [];
    for (const command of builtinCommands) {
      if (seen.has(command.name)) continue;
      seen.add(command.name);
      list.push(command);
    }
    for (const command of advertisedCommands) {
      if (!supportedCommands.has(command.name) || seen.has(command.name)) continue;
      seen.add(command.name);
      list.push(command);
    }
    return list;
  }, [advertisedCommands, builtinCommands]);
  const visibleCommands = commands.filter(command => query === undefined || command.name.toLowerCase().includes(query) || command.description.toLowerCase().includes(query));
  const visibleSkills = skills.filter(skill => query === undefined || skill.name.toLowerCase().includes(query) || skill.description.toLowerCase().includes(query));
  const commandPanel = panel === 'commands' || (query !== undefined && panel === undefined);
  const allWorkspaceOptions = workspaceOptions ?? EMPTY_WORKSPACE_OPTIONS;
  const visibleWorkspaces = useMemo(
    () => filterWorkspaceOptions(allWorkspaceOptions, wsDraft, homeDirectory, locale),
    [allWorkspaceOptions, wsDraft, homeDirectory, locale]
  );
  const trimmedWorkspaceDraft = wsDraft.trim();
  const canApplyCustomWorkspace = Boolean(
    trimmedWorkspaceDraft
    && isExplicitWorkspacePath(trimmedWorkspaceDraft)
    && !allWorkspaceOptions.includes(trimmedWorkspaceDraft)
  );
  const workspaceEnterTarget = resolveWorkspaceEnterTarget(wsDraft, visibleWorkspaces);

  const insertText = (text: string) => {
    const target = editor.current;
    if (!target) {
      onChange(`${value}${value && !/\s$/.test(value) ? ' ' : ''}${text}`);
    } else if (!target.replaceSlashWith(text)) {
      // 没有 `/查询` 就按普通文本插入；编辑器自己判断要不要补前导空格。
      target.insertAtCaret(text);
    }
    setPanel(undefined);
    requestAnimationFrame(() => editor.current?.focus());
  };
  const insertCommand = (name: string) => {
    const target = editor.current;
    if (target) {
      // 先按文档位置删掉光标前的 /查询，再把命令挪到整条消息开头。
      target.replaceSlashWith('');
      target.setValue(`/${name} ${target.getValue().trimStart()}`);
    } else {
      const withoutQuery = query === undefined ? value : replaceSlashQuery(value, '', value.length);
      onChange(`/${name} ${withoutQuery.trimStart()}`);
    }
    setPanel(undefined);
    requestAnimationFrame(() => editor.current?.focus());
  };
  const chooseCommand = (command: ComposerCommand) => insertCommand(command.name);
  const chooseSkill = (name: string) => {
    // Local SKILL.md entries are not necessarily commands advertised by the Agent.
    // Keep those as plain text so the CLI cannot reject them as unknown slash commands.
    if (advertisedCommands.some(command => command.name === name)) insertCommand(name);
    else insertText(L(`请使用 ${name} 技能： `, `Use the ${name} skill: `));
  };
  const addReference = (kind: ComposerReference['kind'], label: string, referenceValue: string) => {
    const normalized = referenceValue.trim();
    if (!normalized || references.some(reference => reference.kind === kind && reference.value === normalized)) return;
    onReferencesChange(current => [...current, { id: `${kind}-${normalized}`, kind, label, value: normalized }]);
    setPanel(undefined);
    requestAnimationFrame(() => editor.current?.focus());
  };
  // 返回 true = 已处理，由编辑器阻止默认行为。
  // Enter 发送；Shift+Enter 换行。命令面板打开时，Enter 选择第一项。
  const keyboard = (event: KeyboardEvent): boolean => {
    // 非 Enter 按键绝不触发 editor.getValue() 全文 Markdown 序列化；
    // Enter 时先走 O(1) 的 hasContent() 判定，确认要发送时才按需读取一次实时文档快照。
    const liveCanSend = event.key === 'Enter'
      ? canSubmitWith(editor.current?.hasContent() ?? (value.trim().length > 0))
      : false;
    const action = composerKeyAction(event, {
      guard: compositionGuard,
      panelOpen: Boolean(panel || query !== undefined),
      commandPanel,
      hasCommand: Boolean(visibleCommands[0]),
      hasSkill: Boolean(visibleSkills[0]),
      canSend: liveCanSend,
      sendShortcut
    });
    switch (action.type) {
      case 'ignore':
      case 'newline':
      case 'pass':
        return false;
      case 'dismiss':
        setPanel(undefined);
        return true;
      // 命令面板打开时，无修饰键的 Enter 仍然选择第一项；其余情况 Enter 发送。
      case 'choose-command':
        chooseCommand(visibleCommands[0]!);
        return true;
      case 'choose-skill':
        chooseSkill(visibleSkills[0]!.name);
        return true;
      case 'send': {
        const currentValue = composerSubmitValue(editor.current?.getValue(), value);
        if (!canSendValue(currentValue)) return true;
        setSubmitEpoch(epoch => epoch + 1);
        onSubmit(currentValue);
        return true;
      }
      // Enter 一律吞掉，不能在发送失败时偷偷换行。
      case 'handled':
        return true;
    }
  };

  const uploadFile = async (file: File | Blob) => {
    if (draftSubmitting) return;
    const id = `upload-${++uploadSeqRef.current}`;
    const name = 'name' in file && file.name ? file.name : L("（未命名文件）", "(Untitled file)");
    const controller = new AbortController();
    activeUploadsRef.current.set(id, controller);
    setUploading(current => [...current, { id, name, controller }]);
    try {
      // 草稿态没有可上传的 sessionId：交给上层暂存，先展示一枚引用 chip。
      if (onAttachFile) {
        const reference = await onAttachFile(file, { signal: controller.signal });
        if (controller.signal.aborted || !activeUploadsRef.current.has(id)) return;
        if (reference) onReferencesChange(current => [...current, reference]);
        setUploadError(undefined);
        return;
      }
      const result = await uploadSessionFile(sessionId, file, { signal: controller.signal });
      if (controller.signal.aborted || !activeUploadsRef.current.has(id)) return;
      // 用函数式更新：并行上传时避免读到过期的 references 互相覆盖。
      onReferencesChange(current => [...current, referenceFromUpload(result, file.type.startsWith('image/'))]);
      setUploadError(undefined);
    } catch (error) {
      if (isUploadAbortError(error, controller.signal) || !activeUploadsRef.current.has(id)) return;
      console.error('File upload failed', error);
      setUploadError(L(`文件上传失败：${error instanceof Error ? error.message : String(error)}`, `Upload failed: ${error instanceof Error ? error.message : String(error)}`));
    } finally {
      activeUploadsRef.current.delete(id);
      setUploading(current => (current.some(item => item.id === id) ? current.filter(item => item.id !== id) : current));
    }
  };

  const renderUploadingRows = (phoneLayout: boolean) => (
    uploading.length > 0 ? (
      <div
        data-testid="composer-uploading-list"
        role="status"
        aria-live="polite"
        className={phoneLayout ? 'flex flex-col gap-1 px-3 pt-1.5' : 'flex flex-col gap-1 px-2.5 pb-1.5 pt-0.5'}
      >
        {uploading.map(item => (
          <div
            key={item.id}
            data-testid="composer-uploading-item"
            data-upload-id={item.id}
            className="ui-status-banner-in flex min-w-0 items-center justify-between gap-2 rounded-lg border border-dashed border-zinc-200 bg-zinc-50/80 px-2 py-1 text-caption text-zinc-600"
          >
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <RefreshCw size={13} strokeWidth={1.75} aria-hidden="true" className="shrink-0 animate-spin text-zinc-400"/>
              <span className="min-w-0 truncate" title={item.name}>
                {L(`正在上传 ${item.name}…`, `Uploading ${item.name}…`)}
              </span>
            </div>
            <HoverTooltip content={L("取消上传", "Cancel upload")} side="top">
              <button
                type="button"
                data-testid="composer-upload-cancel"
                data-upload-id={item.id}
                onClick={() => cancelUpload(item.id)}
                aria-label={L(`取消上传 ${item.name}`, `Cancel upload ${item.name}`)}
                className={phoneLayout
                  ? 'ui-press grid h-7 w-7 shrink-0 place-items-center rounded-md text-zinc-400 transition-colors touch-manipulation active:bg-zinc-200 active:text-zinc-800'
                  : 'ui-press grid h-5 w-5 shrink-0 place-items-center rounded-md text-zinc-400 transition-colors touch-manipulation hover:bg-zinc-200/70 hover:text-zinc-800 active:bg-zinc-200'}
              >
                <X size={13} strokeWidth={1.75}/>
              </button>
            </HoverTooltip>
          </div>
        ))}
      </div>
    ) : null
  );

  // 编辑器内部的文件粘贴 / 拖放由 ComposerEditor 处理（它会 preventDefault，避免 CodeMirror 把文件当文本读入）。
  // 这里兜底处理落在卡片其他区域（内边距、底栏）的拖放。
  const onDrop = (event: React.DragEvent<HTMLDivElement>) => {
    if (event.defaultPrevented) return;
    event.preventDefault();
    const files = event.dataTransfer?.files;
    if (!files) return;
    for (const file of files) {
      void uploadFile(file);
    }
  };

  const onDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    if (event.dataTransfer?.types?.includes('Files')) {
      event.preventDefault();
    }
  };

  const resolvedComposerAiContext = useCallback((): LlmAssistContext => {
    const base = typeof aiContext === 'function' ? aiContext() : (aiContext ?? {});
    const paperExtra = paperQuote
      ? L(
          `用户正在阅读 PDF《${paperQuote.title}》（第 ${paperQuote.page} 页），并引用了以下段落准备提问：\n「${paperQuote.quote.slice(0, 600)}」\n请基于这段引用猜测用户最可能想问的简洁问题。`,
          `User is reading PDF "${paperQuote.title}" (p.${paperQuote.page}) and quoted:\n"${paperQuote.quote.slice(0, 600)}"\nDraft a concise question the user likely wants to ask about this excerpt.`
        )
      : undefined;
    const mergedExtra = [base.extra, paperExtra].filter(Boolean).join('\n\n') || undefined;
    return {
      field: draft ? L("新会话首条消息", "First message for new session") : L("会话消息输入框", "Session message input"),
      ...(currentAgent?.name ? { agentName: currentAgent.name } : {}),
      ...(workspacePath ? { cwd: workspacePath } : {}),
      ...(currentModel ? { model: currentModel } : {}),
      ...base,
      ...(mergedExtra ? { extra: mergedExtra } : {})
    };
  }, [aiContext, draft, currentAgent?.name, workspacePath, currentModel, paperQuote, L]);

  const applyComposerAiText = useCallback((next: string) => {
    if (editor.current) {
      editor.current.setValue(next);
      requestAnimationFrame(() => editor.current?.focus());
    } else {
      onChange(next);
    }
  }, [onChange]);

  const modelSwitchDisabledTooltip = L(
    'Herdr 引擎不支持会话运行中切换模型；请在新建或重启会话时指定',
    'Herdr does not support live model switching; pick a model when starting a new session'
  );
  const reasoningSwitchDisabledTooltip = L(
    'Herdr 引擎不支持会话运行中切换思考深度；请在新建或重启会话时指定',
    'Herdr does not support live reasoning switching; pick it when starting a new session'
  );
  const effectiveEngine: ExecutionEngineId = engine ?? 'acpx';
  const effectiveOrchestratorMode: SessionOrchestratorMode = orchestratorMode ?? 'off';
  const superagentActive = effectiveOrchestratorMode === 'on' || effectiveOrchestratorMode === 'once';
  const showDraftEngineSelector = Boolean(draft && !lockedTarget && onEngineChange);
  const showSessionEngineBadge = Boolean(!draft && !lockedTarget);
  const showTopRightSuperagent = Boolean(!lockedTarget && onOrchestratorModeChange);
  const reasoningTierLevel = resolveReasoningEffortLevel(activeReasoningId, reasoningTriggerDisplay);
  const showTopLeftPlugins = effectiveOutputPlugins.length > 0;
  const showComposerHeader = Boolean(
    showTopLeftPlugins
    || (!lockedTarget && (showTopRightSuperagent || showDraftEngineSelector || showSessionEngineBadge))
  );
  const cascadeLayout = resolveCascadePickerLayout({
    showAgentColumn: showAgentControl,
    agentCount: (agents ?? []).length,
    reasoningEffortsCount: reasoningEfforts.length,
    reasoningCatalogLoading,
    switchingReasoningEffort,
    liveReasoningSwitchDisabled
  });
  const isCascadePanel = panel === 'models' || panel === 'agent' || panel === 'reasoning';
  const superagentTooltip = getSuperagentTooltip(L, effectiveOrchestratorMode, Boolean(draft));
  const superagentOptions = useMemo(() => getSuperagentModeOptions(L, Boolean(draft)), [L, draft]);
  const superagentStatusShort = getSuperagentShortStatus(L, effectiveOrchestratorMode);
  const hasCustomizedTools = Boolean(
    editorMode === 'plain'
    || Boolean(draft && systemPrompt?.trim())
  );
  const isPluginsDown = panel === 'plugins' && pluginsPopoverPlacement.direction === 'down';
  const isSuperagentDown = panel === 'superagent' && superagentPopoverPlacement.direction === 'down';
  const popoverPlacement = panel === 'plugins'
    ? (isPluginsDown ? 'bottom-start' : 'top-start')
    : panel === 'superagent' || panel === 'tools'
      ? (isSuperagentDown ? 'bottom-end' : 'top-end')
      : 'top';
  const anyPanelOpen = Boolean(commandPanel || panel === 'models' || panel === 'reasoning' || panel === 'agent' || panel === 'engine' || panel === 'superagent' || panel === 'workspace' || panel === 'systemPrompt' || panel === 'plugins' || panel === 'tools');
  const [embeddedPopoverRect, setEmbeddedPopoverRect] = useState<{ left: number; bottom: number; width: number; maxHeight: number }>();
  const useEmbeddedPortalPopover = Boolean(embedded && !isPhoneShell && !useMobileSheet && anyPanelOpen);
  useLayoutEffect(() => {
    if (!useEmbeddedPortalPopover) return;
    const update = () => {
      const rect = cardRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.max(260, Math.min(rect.width, window.innerWidth - 16));
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
      const bottom = Math.max(12, window.innerHeight - rect.top + 8);
      const maxHeight = Math.max(180, Math.min(440, rect.top - 16));
      setEmbeddedPopoverRect({ left, bottom, width, maxHeight });
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [useEmbeddedPortalPopover, panel]);
  const autoFocusInput = shouldAutoFocusPanelInput();
  const sheetCloseButton = useMobileSheet ? (
    <button
      type="button"
      onClick={() => setPanel(undefined)}
      data-testid="composer-sheet-close"
      aria-label={L("关闭选择面板", "Close picker")}
      className="ml-auto grid h-11 w-11 shrink-0 place-items-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
    >
      <X size={18}/>
    </button>
  ) : null;
  const cascadePickerCommonProps = {
    showAgentColumn: showAgentControl,
    agents: agents ?? [],
    activeAgentId,
    switchingAgent,
    pendingAgentId,
    onAgentChange,
    models,
    modelQuery,
    onModelQueryChange: setModelQuery,
    activeModelId,
    switchingModel,
    pendingModel,
    refreshingModels,
    allowCustomModel,
    effectiveEngine,
    modelReadiness,
    modelWarning,
    modelWarningDetail,
    onModelChange,
    onSaveExtraModel,
    savingExtraModel,
    onRefreshModels,
    reasoningEfforts,
    activeReasoningId,
    switchingReasoningEffort,
    pendingReasoningEffort,
    reasoningCatalogLoading,
    liveReasoningSwitchDisabled,
    onReasoningEffortChange,
    onClose: () => setPanel(undefined),
    autoFocusSearch: autoFocusInput,
    initialStep: (panel === 'agent' ? 'agent' : panel === 'reasoning' ? 'reasoning' : 'model') as 'agent' | 'model' | 'reasoning'
  };

  const panelContent = (
    <>
      {commandPanel && (
        <div data-testid="composer-slash-menu" className={useMobileSheet ? 'flex min-h-0 flex-1 flex-col' : undefined}>
          {useMobileSheet && (
            <div className="flex shrink-0 items-center border-b border-zinc-100 px-4 py-2.5">
              <span className="mr-2 grid h-6 w-6 place-items-center rounded-md bg-zinc-100 font-mono text-[13px] font-semibold text-zinc-700">/</span>
              <span className="text-[14px] font-semibold text-zinc-900">{L("命令与 Skill", "Commands & Skills")}</span>
              {sheetCloseButton}
            </div>
          )}
          <div className={`overflow-y-auto overscroll-contain ${useMobileSheet ? 'min-h-0 flex-1 space-y-0.5 p-2.5' : 'max-h-[min(20rem,45dvh)] p-1.5'}`}>
            {visibleCommands.length > 0 && <div className="px-2.5 pb-1.5 pt-1 text-[12px] font-semibold text-zinc-400">{L("命令", "Commands")}</div>}
            {visibleCommands.map(command => (
              <button
                key={command.name}
                type="button"
                data-testid="composer-command-item"
                onMouseDown={event => event.preventDefault()}
                onClick={() => chooseCommand(command)}
                className={`flex w-full items-center gap-3 text-left hover:bg-zinc-100 ${useMobileSheet ? 'min-h-[48px] rounded-xl px-3 py-2.5 active:bg-zinc-100' : 'rounded-lg px-2.5 py-2'}`}
              >
                <span className={`grid ${useMobileSheet ? 'h-9 w-9' : 'h-7 w-7'} shrink-0 place-items-center rounded-lg bg-zinc-100 font-mono ${useMobileSheet ? 'text-[14px]' : 'text-[13px]'} text-zinc-700`}>/</span>
                <span className="min-w-0 flex-1">
                  <span className={`block font-medium text-zinc-800 ${useMobileSheet ? 'text-[14px]' : 'text-[12px]'}`}>/{command.name}</span>
                  <span className="block truncate text-[12px] text-zinc-500">{command.description || L("Agent 提供的命令", "Commands provided by Agent")}</span>
                </span>
              </button>
            ))}
            {visibleSkills.length > 0 && <div className="mx-2 mt-1 border-t border-zinc-100 px-0.5 pb-1 pt-2 text-[12px] font-semibold text-zinc-400">Skills</div>}
            {visibleSkills.map(skill => (
              <button
                key={skill.path}
                type="button"
                data-testid="composer-skill-item"
                onMouseDown={event => event.preventDefault()}
                onClick={() => chooseSkill(skill.name)}
                className={`flex w-full items-center gap-3 text-left hover:bg-zinc-100 ${useMobileSheet ? 'min-h-[48px] rounded-xl px-3 py-2.5 active:bg-zinc-100' : 'rounded-lg px-2.5 py-2'}`}
              >
                <span className={`grid ${useMobileSheet ? 'h-9 w-9' : 'h-7 w-7'} shrink-0 place-items-center rounded-lg bg-amber-50 text-amber-700`}><Sparkles size={useMobileSheet ? 15 : 13}/></span>
                <span className="min-w-0 flex-1">
                  <span className={`block font-medium text-zinc-800 ${useMobileSheet ? 'text-[14px]' : 'text-[12px]'}`}>{skill.name}</span>
                  <span className="block truncate text-[12px] text-zinc-500">{skill.description || skill.path}</span>
                </span>
              </button>
            ))}
            {!visibleCommands.length && !visibleSkills.length && <div className="px-3 py-6 text-center text-xs text-zinc-500">{L("没有匹配项", "No matches")}</div>}
          </div>
        </div>
      )}
      {isCascadePanel && useMobileSheet && (
        <ComposerModelCascadePicker
          {...cascadePickerCommonProps}
          mobileSheet={true}
        />
      )}
      {panel === 'tools' && (
        <div
          data-testid="composer-tools-popover"
          className={useMobileSheet ? 'flex min-h-0 flex-1 flex-col' : 'p-1.5'}
          onKeyDown={event => {
            if (event.key === 'Escape') {
              event.preventDefault();
              setPanel(undefined);
            }
          }}
        >
          {useMobileSheet && (
            <div className="flex shrink-0 items-center border-b border-zinc-200 px-4 py-2.5">
              <Settings2 size={16} strokeWidth={1.75} className="mr-2 shrink-0 text-zinc-500"/>
              <span className="text-title text-zinc-900">{L('输入偏好', 'Input Preferences')}</span>
              {sheetCloseButton}
            </div>
          )}
          <div className={useMobileSheet ? 'space-y-1 p-3' : 'space-y-0.5'}>
            {draft && onSystemPromptChange && (
              <button
                type="button"
                data-composer-panel-trigger
                data-testid="draft-system-prompt-trigger"
                disabled={draftSubmitting}
                onClick={() => setPanel('systemPrompt')}
                className="ui-press flex h-9 w-full items-center justify-between gap-2 rounded-lg px-2.5 text-left text-body text-zinc-800 hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <span className="inline-flex items-center gap-2">
                  <BookOpen size={14} strokeWidth={1.75} className="shrink-0 text-zinc-500"/>
                  <span>{L('系统提示词', 'System Prompt')}</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  {Boolean(systemPrompt?.trim()) && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-accent"/>}
                  <ChevronRight size={14} strokeWidth={1.75} className="text-zinc-400"/>
                </span>
              </button>
            )}
            <div
              data-testid="composer-editor-mode-toggle"
              data-mode={editorMode}
              className="flex h-9 items-center justify-between gap-2 rounded-lg px-2.5 text-body text-zinc-800"
            >
              <span className="inline-flex items-center gap-2">
                <FileText size={14} strokeWidth={1.75} className="shrink-0 text-zinc-500"/>
                <span>{L('纯文本输入', 'Plain Text')}</span>
              </span>
              <Switch
                size="small"
                className="shrink-0"
                checked={editorMode === 'plain'}
                disabled={draftSubmitting}
                aria-label={editorMode === 'plain' ? L('切回富文本输入模式', 'Switch to rich text input mode') : L('切换为纯文本输入模式', 'Switch to plain text input mode')}
                onChange={toggleEditorMode}
              />
            </div>
          </div>
        </div>
      )}
      {panel === 'engine' && onEngineChange && (
        <div data-testid="composer-engine-popover" className={useMobileSheet ? 'flex min-h-0 flex-1 flex-col' : undefined} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); setPanel(undefined); } }}>
          <div className={`flex shrink-0 items-center border-b border-zinc-200 ${useMobileSheet ? 'px-4 py-2.5' : 'px-3 py-2.5'}`}>
            <Cpu size={14} strokeWidth={1.75} className="mr-2 shrink-0 text-zinc-500"/>
            <span className="text-body font-semibold text-zinc-900">{L('执行引擎', 'Execution Engine')}</span>
            {sheetCloseButton}
          </div>
          <div className={`overflow-y-auto overscroll-contain ${useMobileSheet ? 'min-h-0 flex-1 space-y-1.5 p-3' : 'space-y-1 p-1.5'}`}>
            <button type="button" data-testid="composer-engine-option-acpx" onClick={() => { onEngineChange('acpx'); setPanel(undefined); }} className={`ui-press flex w-full items-start gap-2.5 text-left transition-colors ${useMobileSheet ? 'min-h-[56px] rounded-xl px-3 py-3' : 'rounded-lg px-2.5 py-2'} ${effectiveEngine === 'acpx' ? 'bg-zinc-100' : 'hover:bg-zinc-100'}`}>
              <span className="mt-0.5 w-4 shrink-0 text-accent">{effectiveEngine === 'acpx' && <Check size={14} strokeWidth={1.75}/>}</span>
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-1.5 text-body font-semibold text-zinc-900">
                  <span>ACPX</span>
                </span>
                <span className="mt-0.5 block text-caption text-zinc-500">{L('结构化工具卡、思考流与会话内热切模型。', 'Structured tool cards, thinking stream, and live model switching.')}</span>
              </span>
            </button>
            <button type="button" data-testid="composer-engine-option-herder" onClick={() => { onEngineChange('herder'); setPanel(undefined); }} className={`ui-press flex w-full items-start gap-2.5 text-left transition-colors ${useMobileSheet ? 'min-h-[56px] rounded-xl px-3 py-3' : 'rounded-lg px-2.5 py-2'} ${effectiveEngine === 'herder' ? 'bg-zinc-100' : 'hover:bg-zinc-100'}`}>
              <span className="mt-0.5 w-4 shrink-0 text-accent">{effectiveEngine === 'herder' && <Check size={14} strokeWidth={1.75}/>}</span>
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-1.5 text-body font-semibold text-zinc-900">
                  <span>Herdr</span>
                  {!herderAvailable && (
                    <span className="rounded-md bg-zinc-100 px-1.5 py-px text-micro text-warning">
                      {L('未安装 · 可一键安装', 'Not installed · 1-Click')}
                    </span>
                  )}
                </span>
                <span className="mt-0.5 block text-caption text-zinc-500">{L('直驱本地原生 CLI，支持实时终端完整交互。', 'Runs local native CLIs directly with live terminal interaction.')}</span>
              </span>
            </button>
          </div>
        </div>
      )}
      {panel === 'superagent' && onOrchestratorModeChange && (
        <div
          role="menu"
          data-testid="composer-superagent-popover"
          data-scope={draft ? 'draft' : 'session'}
          aria-label={L('SuperAgent 编排模式', 'SuperAgent Orchestration Mode')}
          className={useMobileSheet ? 'flex min-h-0 flex-1 flex-col' : undefined}
          onKeyDown={event => {
            if (event.key === 'Escape') {
              event.preventDefault();
              setPanel(undefined);
            }
          }}
        >
          <div className={`flex shrink-0 items-center border-b border-zinc-100 ${useMobileSheet ? 'px-4 py-2.5' : 'px-3 py-2.5'}`}>
            <Zap
              size={useMobileSheet ? 15 : 13}
              className={`mr-2 shrink-0 ${
                effectiveOrchestratorMode === 'on'
                  ? 'fill-current text-sky-600 dark:text-sky-400'
                  : effectiveOrchestratorMode === 'once'
                    ? 'text-amber-600'
                    : 'text-zinc-500'
              }`}
            />
            <span className={useMobileSheet ? 'text-[14px] font-semibold text-zinc-900' : 'text-xs font-semibold text-zinc-900'}>
              {draft ? L('新会话 · SuperAgent 编排', 'New Session · SuperAgent') : L('SuperAgent 编排模式', 'SuperAgent Mode')}
            </span>
            <span className={`ml-auto shrink-0 rounded-full border px-1.5 py-px text-micro font-medium ${
              effectiveOrchestratorMode === 'on'
                ? 'border-sky-200 bg-sky-50 text-sky-700'
                : effectiveOrchestratorMode === 'once'
                  ? 'border-amber-200 bg-amber-50 text-amber-700'
                  : 'border-zinc-200 bg-zinc-50 text-zinc-500'
            }`}>
              {superagentStatusShort}
            </span>
            {sheetCloseButton}
          </div>
          <div className={`overflow-y-auto overscroll-contain ${useMobileSheet ? 'min-h-0 flex-1 space-y-1 p-3' : 'space-y-0.5 p-1.5'}`}>
            {superagentOptions.map(opt => {
              const selected = effectiveOrchestratorMode === opt.value;
              const selectedTone = opt.value === 'once'
                ? 'bg-amber-50/75 text-zinc-900'
                : opt.value === 'on'
                  ? 'bg-sky-50/80 text-zinc-900'
                  : 'bg-zinc-50 text-zinc-900 dark:bg-zinc-100/70';
              const radioTone = selected
                ? (opt.value === 'once'
                    ? 'border-amber-600 bg-warning text-white'
                    : opt.value === 'on'
                      ? 'border-sky-600 bg-accent text-white'
                      : 'border-zinc-700 bg-zinc-700 text-white dark:border-zinc-400 dark:bg-zinc-400')
                : 'border-zinc-300 bg-white text-transparent';
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  data-testid={`composer-superagent-opt-${opt.value}`}
                  disabled={switchingOrchestrator}
                  onClick={() => {
                    setPanel(undefined);
                    if (opt.value !== effectiveOrchestratorMode) onOrchestratorModeChange(opt.value);
                  }}
                  className={`ui-press flex w-full items-start gap-2.5 text-left transition-colors disabled:opacity-50 ${
                    useMobileSheet ? 'min-h-[54px] rounded-xl px-3 py-2.5' : 'rounded-lg px-2.5 py-2'
                  } ${selected ? selectedTone : 'text-zinc-700 hover:bg-zinc-100'}`}
                >
                  <span className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border ${radioTone}`}>
                    <Check size={10} strokeWidth={3}/>
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className={`block font-medium leading-4 ${useMobileSheet ? 'text-[14px]' : 'text-body'}`}>{opt.title}</span>
                    <span className={`mt-0.5 block leading-4 text-zinc-500 ${useMobileSheet ? 'text-body leading-5' : 'text-[11px]'}`}>{opt.desc}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
      {/* reasoning & agent panels are unified inside ComposerModelCascadePicker above */}
      {panel === 'workspace' && (
        <div data-testid="composer-workspace-popover" className={useMobileSheet ? 'flex min-h-0 flex-1 flex-col' : undefined}>
          <div className={`flex shrink-0 items-center border-b border-zinc-100 ${useMobileSheet ? 'px-4 py-2.5' : 'px-3 py-2.5'}`}>
            <FolderOpen size={useMobileSheet ? 15 : 13} className="mr-2 shrink-0 text-zinc-500"/>
            <span className={useMobileSheet ? 'text-[14px] font-semibold text-zinc-900' : 'text-xs font-semibold'}>{L("工作目录", "Workspace")}</span>
            <span className="ml-auto hidden text-[12px] text-zinc-400 sm:inline">{L("回车应用", "Enter to apply")}</span>
            {sheetCloseButton}
          </div>
          <div className={`flex shrink-0 items-center gap-1.5 border-b border-zinc-100 ${useMobileSheet ? 'px-3.5 py-2.5' : 'px-2.5 py-2'}`}>
            <Search size={useMobileSheet ? 15 : 13} className="shrink-0 text-zinc-400"/>
            <input
              autoFocus={autoFocusInput}
              data-testid="composer-workspace-input"
              value={wsDraft}
              onChange={event => setWsDraft(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  if (wsDraft) setWsDraft('');
                  else setPanel(undefined);
                } else if (event.key === 'Enter') {
                  event.preventDefault();
                  if (workspaceEnterTarget) {
                    onWorkspaceChange?.(workspaceEnterTarget);
                    setPanel(undefined);
                  }
                }
              }}
              placeholder={L("筛选最近目录或输入 /绝对路径", "Filter recent directories or enter /absolute/path")}
              aria-label={L("筛选工作目录或输入绝对路径", "Filter workspace directories or enter absolute path")}
              spellCheck={false}
              className={`min-w-0 flex-1 rounded-lg border border-zinc-300 bg-white font-mono text-zinc-700 outline-none placeholder:font-sans placeholder:text-zinc-400 focus:border-zinc-400 ${useMobileSheet ? 'h-11 px-3 text-[16px]' : 'h-8 rounded-md px-2 text-[12px]'}`}
            />
            {wsDraft && <button type="button" data-testid="composer-workspace-clear" onClick={() => setWsDraft('')} aria-label={L("清空目录筛选", "Clear directory filter")} className={`grid shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 ${useMobileSheet ? 'h-10 w-10' : 'h-6 w-6 rounded-md'}`}><X size={useMobileSheet ? 16 : 12}/></button>}
            {directoryPickerAvailable && <HoverTooltip content={pickingDirectory ? L("选择中…", "Selecting…") : L("选择目录", "Browse")}><button type="button" disabled={pickingDirectory} onClick={() => { onPickDirectory?.(); setPanel(undefined); }} aria-label={L("选择目录", "Browse")} className={`grid shrink-0 place-items-center rounded-lg text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-40 ${useMobileSheet ? 'h-11 w-11' : 'h-8 w-8 rounded-md'}`}>{pickingDirectory ? <RefreshCw size={13} className="animate-spin"/> : <FolderOpen size={useMobileSheet ? 16 : 13}/>}</button></HoverTooltip>}
          </div>
          <div className="shrink-0 border-b border-zinc-100 p-1.5">
            <button type="button" data-testid="composer-workspace-default" onClick={() => { onWorkspaceChange?.(''); setPanel(undefined); }} className={`flex w-full items-center gap-2 text-left hover:bg-zinc-100 ${useMobileSheet ? 'min-h-[46px] rounded-xl px-3 py-2.5' : 'rounded-lg px-2.5 py-2'}`}><span className="w-4 shrink-0">{!workspacePath && <Check size={useMobileSheet ? 15 : 12}/>}</span><span className={`min-w-0 flex-1 truncate text-zinc-700 ${useMobileSheet ? 'text-[14px]' : 'text-[13px]'}`}>{L("使用 Agent 默认目录", "Use Agent default directory")}</span></button>
          </div>
          <div className={`overflow-y-auto overscroll-contain ${useMobileSheet ? 'min-h-0 flex-1 space-y-0.5 p-2.5' : 'max-h-72 p-1.5'}`}>
            {canApplyCustomWorkspace && <button type="button" data-testid="composer-workspace-custom-apply" onClick={() => { onWorkspaceChange?.(trimmedWorkspaceDraft); setPanel(undefined); }} className={`ui-press mb-1 flex w-full items-center gap-2 border border-emerald-200 bg-emerald-50/70 text-left text-emerald-800 hover:bg-emerald-100/70 ${useMobileSheet ? 'min-h-[46px] rounded-xl px-3 py-2.5 text-body' : 'rounded-lg px-2.5 py-2 text-xs'}`}><FolderOpen size={useMobileSheet ? 14 : 12} className="shrink-0"/><span className="min-w-0 flex-1 truncate">{L(`使用路径：${trimmedWorkspaceDraft}`, `Use path: ${trimmedWorkspaceDraft}`)}</span></button>}
            {visibleWorkspaces.map(path => <button key={path} type="button" data-testid="composer-workspace-option" data-workspace-path={path} onClick={() => { onWorkspaceChange?.(path); setPanel(undefined); }} className={`flex w-full items-start gap-2 text-left hover:bg-zinc-100 ${useMobileSheet ? `min-h-[48px] rounded-xl px-3 py-2.5 ${workspacePath === path ? 'bg-zinc-100' : ''}` : 'rounded-lg px-2.5 py-2'}`}><span className="mt-0.5 w-4 shrink-0">{workspacePath === path && <Check size={useMobileSheet ? 15 : 12}/>}</span><span className="min-w-0 flex-1"><span className={`block truncate text-zinc-700 ${useMobileSheet ? 'text-[14px] font-medium' : 'text-[13px]'}`}>{displayWorkspaceLabel(path, homeDirectory, locale)}</span><span className="mt-0.5 block truncate font-mono text-[12px] text-zinc-400">{path}</span></span></button>)}
            {!visibleWorkspaces.length && !canApplyCustomWorkspace && <div data-testid="composer-workspace-empty" className="px-3 py-4 text-center text-[12px] text-zinc-400">{trimmedWorkspaceDraft ? L("没有匹配的目录", "No matching directories") : L("还没有其他工作区", "No other workspaces yet")}</div>}
          </div>
        </div>
      )}
      {panel === 'systemPrompt' && onSystemPromptChange && (
        <div className={useMobileSheet ? 'flex min-h-0 flex-1 flex-col' : undefined}>
          <div className={`flex shrink-0 flex-wrap items-center gap-2 border-b border-zinc-100 ${useMobileSheet ? 'px-4 py-2.5' : 'px-3 py-2'}`}>
            <BookOpen size={useMobileSheet ? 15 : 13} className="shrink-0 text-zinc-500"/>
            <span className={useMobileSheet ? 'text-[14px] font-semibold text-zinc-900' : 'text-xs font-semibold text-zinc-900'}>{L("会话 System Prompt", "Session System Prompt")}</span>
            <div className="ml-auto flex items-center gap-1.5">
              <AiTextAssistControl
                mode="prompt_write"
                variant="pill"
                size="xs"
                popoverSide="top"
                popoverAlign="end"
                value={systemPrompt ?? ''}
                onChange={onSystemPromptChange}
                onFlash={systemPromptFlash.triggerFlash}
                context={() => ({
                  field: L("新会话 System Prompt", "New Session System Prompt"),
                  purpose: L("创建会话时隐式注入给 Agent 的系统提示词，约束角色、工作规范与输出风格", "System prompt implicitly injected at session creation to guide role, rules, and output style"),
                  ...(currentAgent?.name ? { agentName: currentAgent.name } : {}),
                  ...(workspacePath ? { cwd: workspacePath } : {}),
                  ...(currentModel ? { model: currentModel } : {})
                })}
                testId="draft-system-prompt-ai"
              />
              {sheetCloseButton}
            </div>
          </div>
          <div className={`space-y-2.5 ${useMobileSheet ? 'p-4' : 'space-y-2 p-3'}`}>
            <textarea
              autoFocus={autoFocusInput}
              rows={5}
              value={systemPrompt ?? ''}
              onChange={event => onSystemPromptChange(event.target.value)}
              onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setPanel(undefined); } }}
              placeholder={L("可选：为本会话设定角色、编码约束或输出要求，创建会话时自动写入 Agent System Prompt…", "Optional: define role, coding rules, or output style for this session…")}
              aria-label={L("会话 System Prompt", "Session System Prompt")}
              className={`ui-field w-full resize-y rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono leading-5 text-zinc-800 outline-none placeholder:text-zinc-400 ${useMobileSheet ? 'text-[16px]' : 'px-2.5 text-[12px]'} ${systemPromptFlash.flashClass}`}
            />
            <div className="flex items-center justify-between gap-2 text-caption text-zinc-400">
              <span className="tabular-nums" title={systemPromptTokens.title}>{systemPromptTokens.label} · {L("创建会话时注入", "Injected on creation")}</span>
              <div className="flex items-center gap-1.5">
                {Boolean(systemPrompt?.trim()) && <button type="button" onClick={() => onSystemPromptChange('')} className={`rounded-lg text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 ${useMobileSheet ? 'min-h-[44px] px-3.5 text-[13px]' : 'rounded-md px-2 py-1'}`}>{L("清空", "Clear")}</button>}
                <button type="button" onClick={() => setPanel(undefined)} className={`rounded-lg bg-zinc-900 font-medium text-white hover:bg-zinc-700 ${useMobileSheet ? 'min-h-[44px] px-4 text-[13px]' : 'rounded-md px-2.5 py-1'}`}>{L("完成", "Done")}</button>
              </div>
            </div>
          </div>
        </div>
      )}
      {panel === 'plugins' && effectiveOutputPlugins.length > 0 && (
        <div data-testid="composer-output-plugins-popover" data-scope={effectivePluginsScope} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); setPanel(undefined); } }} className="flex min-h-0 flex-1 flex-col">
          <div className={`flex shrink-0 flex-wrap items-center gap-2 border-b border-zinc-100 ${useMobileSheet ? 'px-4 py-2.5' : 'px-3 py-2.5'}`}>
            <Puzzle size={useMobileSheet ? 15 : 13} className="shrink-0 text-sky-600 dark:text-sky-400"/>
            <span className={useMobileSheet ? 'text-[14px] font-semibold text-zinc-900' : 'text-xs font-semibold text-zinc-900'}>{pluginsPopoverTitle}</span>
            <span className="rounded-full border border-zinc-200 bg-zinc-50 px-1.5 py-px text-micro font-medium tabular-nums text-zinc-500">
              {enabledPluginCount} / {effectiveOutputPlugins.length}  {L("已启用", "Enabled")}
            </span>
            <div className="ml-auto flex shrink-0 items-center gap-1">
              {overriddenPluginCount > 0 && onResetAllOutputPlugins && (
                <button
                  type="button"
                  data-testid="composer-plugins-reset-all"
                  onClick={() => onResetAllOutputPlugins()}
                  className={`ui-press inline-flex items-center gap-1 rounded-lg font-medium text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 ${useMobileSheet ? 'h-10 px-2.5 text-[12px]' : 'h-6 rounded-md px-2 text-[11px]'}`}
                >
                  <RotateCcw size={useMobileSheet ? 12 : 11}/>
                  <span>{L("恢复默认", "Reset Defaults")}</span>
                </button>
              )}
              {onOpenOutputPluginsCenter && (
                <button
                  type="button"
                  data-testid="composer-plugins-open-center"
                  onClick={() => { setPanel(undefined); onOpenOutputPluginsCenter(); }}
                  className={`ui-press inline-flex items-center gap-1 rounded-lg font-medium text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 ${useMobileSheet ? 'h-10 px-2.5 text-[12px]' : 'h-6 rounded-md px-2 text-[11px]'}`}
                >
                  <Settings2 size={useMobileSheet ? 12 : 11}/>
                  <span>{L("全局插件中心", "Plugin Center")}</span>
                </button>
              )}
              {sheetCloseButton}
            </div>
          </div>
          <div data-testid="composer-plugins-scope-banner" className="shrink-0 border-b border-zinc-100 bg-zinc-50/60 px-3.5 py-2 text-caption leading-4 text-zinc-500 sm:px-3 sm:py-1.5 sm:text-[11px]">
            {pluginsScopeBannerText}
          </div>
          <div className={`min-h-0 flex-1 divide-y divide-zinc-100 overflow-y-auto overscroll-contain ${useMobileSheet ? 'p-2.5' : 'max-h-72 p-1.5'}`}>
            {effectiveOutputPlugins.map(plugin => {
              const localizedPlugin = localizeOutputPluginDisplay(plugin, locale);
              const larkSupported = pluginSupportsLarkChannel(plugin);
              const rowPending = switchingOutputPluginId === plugin.id
                || (plugin.id === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID && switchingAskUserQuestion);
              const isOverridden = plugin.override !== null;
              const overrideText = plugin.override === true
                ? (effectivePluginsScope === 'draft' ? L("新会话开启", "On for new session") : effectivePluginsScope === 'companion' ? L("仅主会话开启", "On for main only") : L("仅本会话开启", "On for session only"))
                : (effectivePluginsScope === 'draft' ? L("新会话关闭", "Off for new session") : effectivePluginsScope === 'companion' ? L("仅主会话关闭", "Off for main only") : L("仅本会话关闭", "Off for session only"));
              const overrideBadgeClass = plugin.override === true
                ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:text-emerald-300'
                : 'border-amber-200 bg-amber-50 text-amber-700 dark:text-amber-300';
              return (
                <div
                  key={plugin.id}
                  data-testid={`composer-plugin-row-${plugin.id}`}
                  data-plugin-id={plugin.id}
                  data-state={plugin.enabled ? 'on' : 'off'}
                  data-override={isOverridden ? 'explicit' : 'inherit'}
                  data-lark-supported={larkSupported ? 'true' : 'false'}
                  className={`flex items-center gap-2.5 rounded-xl transition-colors hover:bg-zinc-50 ${useMobileSheet ? 'min-h-[56px] px-2.5 py-2.5' : 'items-start rounded-lg px-2 py-2'}`}
                >
                  <span className={`grid shrink-0 place-items-center rounded-lg border ${useMobileSheet ? 'h-9 w-9' : 'mt-0.5 h-7 w-7'} ${
                    plugin.enabled
                      ? 'border-sky-200/90 bg-sky-50 text-sky-700 dark:text-sky-300'
                      : 'border-zinc-200 bg-zinc-50 text-zinc-400'
                  }`}>
                    <PluginIcon name={plugin.icon} size={useMobileSheet ? 15 : 13}/>
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={`truncate font-medium text-zinc-900 ${useMobileSheet ? 'text-body' : 'text-body'}`}>{localizedPlugin.name}</span>
                      {!plugin.builtin && (
                        <span className="shrink-0 rounded-full border border-amber-200 bg-amber-50 px-1.5 py-px text-micro font-medium text-amber-700 dark:text-amber-300">
                          {L("扩展", "Custom")}
                        </span>
                      )}
                      {!larkSupported && (
                        <span
                          data-testid={`composer-plugin-channel-${plugin.id}`}
                          className="shrink-0 rounded-full border border-amber-200 bg-amber-50 px-1.5 py-px text-micro font-medium text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-300"
                        >
                          {L("仅 Web / 桌面 · 飞书不支持", "Web & Desktop only · No Feishu/Lark")}
                        </span>
                      )}
                      {isOverridden ? (
                        <span className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-px text-micro font-medium ${overrideBadgeClass}`}>
                          <span>{overrideText}</span>
                          {onSetOutputPlugin && (
                            <button
                              type="button"
                              aria-label={L(`恢复「${localizedPlugin.name}」跟随全局默认`, `Reset "${localizedPlugin.name}" to global default`)}
                              onClick={() => onSetOutputPlugin(plugin.id, null)}
                              className="ml-0.5 underline opacity-80 hover:opacity-100"
                            >
                              {L("重置", "Reset")}
                            </button>
                          )}
                        </span>
                      ) : (
                        <span className="shrink-0 text-micro text-zinc-400">
                          {L("跟随全局", "Follow Global")}
                        </span>
                      )}
                    </div>
                    <p className="mb-0 mt-0.5 line-clamp-2 text-caption leading-4 text-zinc-500 sm:line-clamp-1 sm:text-[11px]">
                      {localizedPlugin.description}
                    </p>
                    {!larkSupported && larkBound && (
                      <p
                        data-testid={`composer-plugin-lark-notice-${plugin.id}`}
                        className="mb-0 mt-1 rounded-md border border-amber-200/90 bg-amber-50/75 px-2 py-1 text-[11px] leading-4 text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-300"
                      >
                        {L(
                          "当前会话已绑定飞书：飞书端不支持此交互渲染，仅在 Web / 桌面端可见；飞书侧将自动降级为文本摘要。",
                          "Bound to Feishu/Lark: interactive UI is not supported in Feishu/Lark (Web & Desktop only); Feishu/Lark receives a plain-text summary."
                        )}
                      </p>
                    )}
                  </div>
                  <Switch
                    size="small"
                    className="shrink-0 sm:mt-1"
                    aria-label={L(`切换插件：${localizedPlugin.name}`, `Toggle plugin: ${localizedPlugin.name}`)}
                    checked={plugin.enabled}
                    loading={rowPending}
                    disabled={sending}
                    onChange={checked => handlePluginToggle(plugin, checked)}
                  />
                </div>
              );
            })}
          </div>
        </div>
      )}
    </>
  );

  const mobileSheetPortal = !isPhoneShell && useMobileSheet && typeof document !== 'undefined'
    ? createPortal(
        <ExitGate open={useMobileSheet} ms={160}>
          <div
            data-testid="composer-mobile-sheet-overlay"
            style={mobileSheetOverlayStyle}
            onClick={event => {
              if (event.target === event.currentTarget) setPanel(undefined);
            }}
            className="ui-overlay fixed inset-0 z-[55] flex flex-col justify-end bg-scrim/40 !p-0"
          >
            <div
              ref={popover}
              role="dialog"
              aria-modal="true"
              data-testid="composer-mobile-sheet"
              className="ui-bottom-sheet flex max-h-[78dvh] w-full flex-col overflow-hidden rounded-t-[20px] border-t border-zinc-200 bg-white pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-3"
            >
              <div className="flex shrink-0 justify-center pb-1 pt-2.5" aria-hidden="true">
                <span className="h-1 w-9 rounded-full bg-zinc-300/90"/>
              </div>
              {panelContent}
            </div>
          </div>
        </ExitGate>,
        document.body
      )
    : null;

  const buildPhoneAgentSheetFrame = useCallback(() => ({
    id: 'phone-composer-agent',
    title: L('选择 Agent', 'Select Agent'),
    detent: 'half' as const,
    testId: 'mobile-agent-sheet',
    content: (
      <div className="divide-y divide-zinc-200/70">
        {(agents ?? []).length === 0 ? (
          <div className="py-6 text-center text-[14px] text-zinc-400">
            {L('没有可用 Agent', 'No available Agents')}
          </div>
        ) : (
          (agents ?? []).map(agent => {
            const selected = agent.id === activeAgentId;
            return (
              <button
                key={agent.id}
                type="button"
                data-testid={`mobile-agent-option-${agent.id}`}
                data-selected={selected ? 'true' : undefined}
                onClick={() => {
                  onAgentChange?.(agent.id);
                  useMobileSheetStore.getState().closeSheet();
                }}
                className="flex min-h-[52px] w-full items-center gap-3 py-2 text-left active:bg-zinc-100"
              >
                <AgentIcon agentId={agent.id} agentName={agent.name} size={18}/>
                <span className="min-w-0 flex-1 truncate text-title font-medium text-zinc-900">
                  {agent.name}
                </span>
                {selected && <Check size={18} className="shrink-0 text-zinc-900"/>}
              </button>
            );
          })
        )}
      </div>
    )
  }), [L, agents, activeAgentId, onAgentChange]);

  const buildPhoneModelSheetFrame = useCallback((asPush: boolean) => ({
    id: 'phone-composer-models',
    title: L('切换模型', 'Model'),
    ...(showAgentControl && currentAgent?.name ? { subtitle: currentAgent.name } : {}),
    detent: 'half' as const,
    testId: 'mobile-model-sheet',
    headerRight: (
      <button
        type="button"
        disabled={refreshingModels}
        onClick={onRefreshModels}
        aria-label={refreshingModels ? L('正在刷新模型列表', 'Refreshing models') : L('刷新模型列表', 'Refresh models')}
        className="grid h-10 w-10 shrink-0 place-items-center rounded-xl text-zinc-500 active:bg-zinc-100 disabled:opacity-45"
      >
        <RefreshCw size={16} className={refreshingModels ? 'animate-spin' : ''}/>
      </button>
    ),
    content: (
      <div>
        <ModelProbeWarningBanner
          warning={modelWarning}
          warningDetail={modelWarningDetail}
          usingCachedModels={models.length > 0}
          refreshing={refreshingModels}
          onRetry={onRefreshModels}
          mobileSheet={true}
          variant="card"
        />
        <div className="divide-y divide-zinc-200/70">
          {models.length === 0 ? (
            !hasModelWarning && (
              <div className="py-6 text-center text-[14px] text-zinc-400">
                {refreshingModels
                  ? L('正在读取可选模型列表…', 'Loading available models…')
                  : L('当前 Agent 暂无可切换模型', 'No switchable models available')}
              </div>
            )
          ) : (
            models.map(item => {
              const selected = item.id === activeModelId;
              const displayId = getModelDisplayId(item);
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`mobile-model-option-${item.id}`}
                  data-selected={selected ? 'true' : undefined}
                  onClick={() => {
                    onModelChange(item.id);
                    if (asPush) useMobileSheetStore.getState().popSheet();
                    else useMobileSheetStore.getState().closeSheet();
                  }}
                  className="flex min-h-[52px] w-full items-center gap-3 py-2 text-left active:bg-zinc-100"
                >
                  <ModelVendorLogo modelId={item.id} modelName={item.name} agentHint={activeAgentId} size={16} className="shrink-0"/>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-title font-medium text-zinc-900">{item.name || displayId}</span>
                    {item.name && item.name !== displayId && <span className="block truncate font-mono text-[12px] text-zinc-500">{displayId}</span>}
                  </span>
                  {selected && <Check size={18} className="shrink-0 text-zinc-900"/>}
                </button>
              );
            })
          )}
        </div>
      </div>
    )
  }), [L, showAgentControl, currentAgent?.name, refreshingModels, onRefreshModels, models, activeModelId, activeAgentId, onModelChange, modelWarning, modelWarningDetail, hasModelWarning]);

  const buildPhoneReasoningSheetFrame = useCallback((asPush: boolean) => ({
    id: 'phone-composer-reasoning',
    title: L('思考深度', 'Reasoning Effort'),
    ...(modelDisplay ? { subtitle: modelDisplay } : {}),
    testId: 'mobile-reasoning-sheet',
    content: (
      <div className="divide-y divide-zinc-200/70">
        {reasoningEfforts.length === 0 ? (
          <div className="py-6 text-center text-[14px] text-zinc-400">
            {refreshingModels
              ? L('正在读取可选思考深度…', 'Loading reasoning efforts…')
              : L('当前模型无思考深度选项', 'No reasoning levels for this model')}
          </div>
        ) : (
          reasoningEfforts.map(item => {
            const selected = item.id === activeReasoningId;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={`mobile-reasoning-option-${item.id}`}
                data-selected={selected ? 'true' : undefined}
                onClick={() => {
                  onReasoningEffortChange(item.id);
                  if (asPush) useMobileSheetStore.getState().popSheet();
                  else useMobileSheetStore.getState().closeSheet();
                }}
                className="flex min-h-[52px] w-full items-center gap-3 py-2 text-left active:bg-zinc-100"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-title font-medium text-zinc-900">{item.name || item.id}</span>
                  {item.name && item.name !== item.id && <span className="block truncate font-mono text-[12px] text-zinc-500">{item.id}</span>}
                </span>
                {selected && <Check size={18} className="shrink-0 text-zinc-900"/>}
              </button>
            );
          })
        )}
      </div>
    )
  }), [L, modelDisplay, reasoningEfforts, refreshingModels, activeReasoningId, onReasoningEffortChange]);

  const buildPhoneSuperagentSheetFrame = useCallback((asPush: boolean) => ({
    id: 'phone-composer-superagent',
    title: draft ? L('新会话 · SuperAgent', 'New Session · SuperAgent') : L('SuperAgent 编排模式', 'SuperAgent Mode'),
    testId: 'mobile-superagent-sheet',
    content: (
      <div className="divide-y divide-zinc-200/70">
        {superagentOptions.map(opt => {
          const selected = effectiveOrchestratorMode === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              role="menuitemradio"
              aria-checked={selected}
              data-testid={`mobile-superagent-opt-${opt.value}`}
              disabled={switchingOrchestrator}
              onClick={() => {
                if (opt.value !== effectiveOrchestratorMode) onOrchestratorModeChange?.(opt.value);
                if (asPush) useMobileSheetStore.getState().popSheet();
                else useMobileSheetStore.getState().closeSheet();
              }}
              className="flex min-h-[56px] w-full items-start gap-3 py-2.5 text-left active:bg-zinc-100 disabled:opacity-50"
            >
              <span className={`mt-1 grid h-5 w-5 shrink-0 place-items-center rounded-full border ${
                selected
                  ? (opt.value === 'once'
                      ? 'border-amber-600 bg-warning text-white'
                      : opt.value === 'on'
                        ? 'border-sky-600 bg-accent text-white'
                        : 'border-zinc-700 bg-zinc-700 text-white dark:border-zinc-400 dark:bg-zinc-400')
                  : 'border-zinc-300 bg-white text-transparent'
              }`}>
                <Check size={12} strokeWidth={3}/>
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[15px] font-medium text-zinc-900">{opt.title}</span>
                <span className="mt-0.5 block text-body leading-snug text-zinc-500">{opt.desc}</span>
              </span>
            </button>
          );
        })}
      </div>
    )
  }), [L, draft, superagentOptions, effectiveOrchestratorMode, switchingOrchestrator, onOrchestratorModeChange]);

  const buildPhoneCascadeSheetFrame = useCallback((asPush: boolean, initialStep: 'agent' | 'model' | 'reasoning' = 'model') => ({
    id: 'phone-composer-cascade',
    title: showAgentControl
      ? L('选择 Agent 与模型', 'Agent & Model')
      : cascadeLayout.hasReasoningLevel
        ? L('模型与思考深度', 'Model & Reasoning')
        : L('选择模型', 'Select Model'),
    detent: 'full' as const,
    testId: 'mobile-cascade-model-sheet',
    content: (
      <div className="-mx-4 -my-2 flex min-h-0 flex-1 flex-col">
        <ComposerModelCascadePicker
          showAgentColumn={showAgentControl}
          agents={agents ?? []}
          activeAgentId={activeAgentId}
          switchingAgent={switchingAgent}
          pendingAgentId={pendingAgentId}
          onAgentChange={onAgentChange}
          models={models}
          modelQuery={modelQuery}
          onModelQueryChange={setModelQuery}
          activeModelId={activeModelId}
          switchingModel={switchingModel}
          pendingModel={pendingModel}
          refreshingModels={refreshingModels}
          allowCustomModel={allowCustomModel}
          effectiveEngine={effectiveEngine}
          modelReadiness={modelReadiness}
          modelWarning={modelWarning}
          modelWarningDetail={modelWarningDetail}
          onModelChange={onModelChange}
          onSaveExtraModel={onSaveExtraModel}
          savingExtraModel={savingExtraModel}
          onRefreshModels={onRefreshModels}
          reasoningEfforts={reasoningEfforts}
          activeReasoningId={activeReasoningId}
          switchingReasoningEffort={switchingReasoningEffort}
          pendingReasoningEffort={pendingReasoningEffort}
          reasoningCatalogLoading={reasoningCatalogLoading}
          liveReasoningSwitchDisabled={liveReasoningSwitchDisabled}
          onReasoningEffortChange={onReasoningEffortChange}
          onClose={() => {
            if (asPush) useMobileSheetStore.getState().popSheet();
            else useMobileSheetStore.getState().closeSheet();
          }}
          autoFocusSearch={false}
          mobileSheet={true}
          hideMobileHeader={true}
          initialStep={initialStep}
        />
      </div>
    )
  }), [
    L, showAgentControl, cascadeLayout.hasReasoningLevel, agents, activeAgentId, switchingAgent, pendingAgentId, onAgentChange,
    models, modelQuery, activeModelId, switchingModel, pendingModel, refreshingModels, allowCustomModel, effectiveEngine, modelReadiness,
    modelWarning, modelWarningDetail,
    onModelChange, onSaveExtraModel, savingExtraModel, onRefreshModels, reasoningEfforts, activeReasoningId, switchingReasoningEffort,
    pendingReasoningEffort, reasoningCatalogLoading, liveReasoningSwitchDisabled, onReasoningEffortChange
  ]);

  const buildPhoneEngineSheetFrame = useCallback((asPush: boolean) => ({
    id: 'phone-composer-engine',
    title: L('执行引擎', 'Execution Engine'),
    subtitle: L('创建会话后固定', 'Fixed on creation'),
    detent: 'half' as const,
    testId: 'mobile-engine-sheet',
    content: (
      <div className="divide-y divide-zinc-200/70">
        <button
          type="button"
          data-testid="mobile-engine-option-acpx"
          onClick={() => {
            onEngineChange?.('acpx');
            if (asPush) useMobileSheetStore.getState().popSheet();
            else useMobileSheetStore.getState().closeSheet();
          }}
          className="flex min-h-[60px] w-full items-start gap-3 py-3 text-left active:bg-zinc-100"
        >
          <Cpu size={18} className="mt-0.5 shrink-0 text-zinc-500"/>
          <span className="min-w-0 flex-1">
            <span className="block text-[15px] font-medium text-zinc-900">ACPX</span>
            <span className="mt-0.5 block text-caption text-zinc-500">{L('结构化工具卡、思考流与会话内热切模型。', 'Structured tool cards, thinking stream & live model switch.')}</span>
          </span>
          {effectiveEngine === 'acpx' && <Check size={18} className="mt-0.5 shrink-0 text-accent"/>}
        </button>
        <button
          type="button"
          data-testid="mobile-engine-option-herder"
          onClick={() => {
            onEngineChange?.('herder');
            if (asPush) useMobileSheetStore.getState().popSheet();
            else useMobileSheetStore.getState().closeSheet();
          }}
          className="flex min-h-[60px] w-full items-start gap-3 py-3 text-left active:bg-zinc-100"
        >
          <TerminalIcon size={18} className="mt-0.5 shrink-0 text-zinc-500"/>
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-1.5 text-[15px] font-medium text-zinc-900">
              <span>Herdr</span>
              {!herderAvailable && (
                <span className="rounded-md bg-zinc-100 px-1.5 py-px text-micro text-warning">
                  {L('未安装', 'Not installed')}
                </span>
              )}
            </span>
            <span className="mt-0.5 block text-caption text-zinc-500">{L('直驱本地原生 CLI，支持实时终端完整交互。', 'Runs local native CLIs directly with live terminal interaction.')}</span>
          </span>
          {effectiveEngine === 'herder' && <Check size={18} className="mt-0.5 shrink-0 text-accent"/>}
        </button>
      </div>
    )
  }), [L, effectiveEngine, herderAvailable, onEngineChange]);

  // 移动端单例 Sheet 打开期间，若异步模型目录/Agent 列表刷新到达则就地更新顶层 Sheet 内容，避免一直停在加载态。
  useEffect(() => {
    if (!isPhoneShell) return;
    const sheetState = useMobileSheetStore.getState();
    const top = sheetState.stack.at(-1);
    if (!top) return;
    const asPush = sheetState.stack.length > 1;
    if (top.id === 'phone-composer-cascade') {
      sheetState.updateTopSheet(buildPhoneCascadeSheetFrame(asPush));
    } else if (top.id === 'phone-composer-agent') {
      sheetState.updateTopSheet(buildPhoneAgentSheetFrame());
    } else if (top.id === 'phone-composer-models') {
      sheetState.updateTopSheet(buildPhoneModelSheetFrame(asPush));
    } else if (top.id === 'phone-composer-reasoning') {
      sheetState.updateTopSheet(buildPhoneReasoningSheetFrame(asPush));
    } else if (top.id === 'phone-composer-superagent') {
      sheetState.updateTopSheet(buildPhoneSuperagentSheetFrame(asPush));
    } else if (top.id === 'phone-composer-engine') {
      sheetState.updateTopSheet(buildPhoneEngineSheetFrame(asPush));
    }
  }, [isPhoneShell, buildPhoneCascadeSheetFrame, buildPhoneAgentSheetFrame, buildPhoneModelSheetFrame, buildPhoneReasoningSheetFrame, buildPhoneSuperagentSheetFrame, buildPhoneEngineSheetFrame]);

  // Phone Shell dedicated 3-segment minimal composer: `[+] [Input] [↑]`, focus-only chip strip,
  // and singleton SheetHost Add Tray with in-sheet Agent / Model / Reasoning / Plugins drill-down (zero nested sheets!).
  if (isPhoneShell) {
    const phoneEditorMode: ComposerEditorMode = editorModeOverride ?? 'plain';
    const showPhoneChips = Boolean(alwaysShowPhoneChips || phoneFocused || phoneKeyboardOpen);

    const openPhoneCascadePicker = (asPush = false, initialStep: 'agent' | 'model' | 'reasoning' = 'model') => {
      dismissEditorKeyboard();
      setModelQuery('');
      const frame = buildPhoneCascadeSheetFrame(asPush, initialStep);
      if (asPush) useMobileSheetStore.getState().pushSheet(frame);
      else useMobileSheetStore.getState().openSheet(frame);
    };

    const openPhoneEnginePicker = (asPush = false) => {
      dismissEditorKeyboard();
      const frame = buildPhoneEngineSheetFrame(asPush);
      if (asPush) useMobileSheetStore.getState().pushSheet(frame);
      else useMobileSheetStore.getState().openSheet(frame);
    };

    const openPhoneAgentPicker = (asPush = false) => {
      dismissEditorKeyboard();
      const frame = buildPhoneAgentSheetFrame();
      if (asPush) useMobileSheetStore.getState().pushSheet(frame);
      else useMobileSheetStore.getState().openSheet(frame);
    };

    const openPhoneModelPicker = (asPush = false) => {
      dismissEditorKeyboard();
      const frame = buildPhoneModelSheetFrame(asPush);
      if (asPush) useMobileSheetStore.getState().pushSheet(frame);
      else useMobileSheetStore.getState().openSheet(frame);
    };

    const openPhoneReasoningPicker = (asPush = false) => {
      dismissEditorKeyboard();
      const frame = buildPhoneReasoningSheetFrame(asPush);
      if (asPush) useMobileSheetStore.getState().pushSheet(frame);
      else useMobileSheetStore.getState().openSheet(frame);
    };

    const openPhoneSuperagentPicker = (asPush = false) => {
      dismissEditorKeyboard();
      const frame = buildPhoneSuperagentSheetFrame(asPush);
      if (asPush) useMobileSheetStore.getState().pushSheet(frame);
      else useMobileSheetStore.getState().openSheet(frame);
    };

    const openPhonePluginsPicker = (asPush = false) => {
      dismissEditorKeyboard();
      const frame = {
        id: 'phone-composer-plugins',
        title: L('输出插件', 'Output Plugins'),
        testId: 'mobile-plugins-sheet',
        content: (
          <div className="divide-y divide-zinc-200/70">
            {effectiveOutputPlugins.map(plugin => {
              const localized = localizeOutputPluginDisplay(plugin, locale);
              const larkSupported = pluginSupportsLarkChannel(plugin);
              return (
                <div
                  key={plugin.id}
                  data-testid={`mobile-plugin-row-${plugin.id}`}
                  data-lark-supported={larkSupported ? 'true' : 'false'}
                  className="flex min-h-[58px] items-start gap-3 py-2.5"
                >
                  <PluginIcon name={plugin.icon} size={18} className="mt-1 shrink-0 text-zinc-500"/>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-[15px] font-medium text-zinc-900">{localized.name}</span>
                      {!larkSupported && (
                        <span
                          data-testid={`mobile-plugin-channel-${plugin.id}`}
                          className="shrink-0 rounded-full border border-amber-200 bg-amber-50 px-1.5 py-px text-micro font-medium text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-300"
                        >
                          {L('仅 Web / 桌面 · 飞书不支持', 'Web & Desktop only · No Feishu/Lark')}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 line-clamp-2 text-body leading-snug text-zinc-500">{localized.description}</div>
                    {!larkSupported && larkBound && (
                      <div
                        data-testid={`mobile-plugin-lark-notice-${plugin.id}`}
                        className="mt-1.5 rounded-lg border border-amber-200/90 bg-amber-50/75 px-2 py-1 text-caption leading-4 text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-300"
                      >
                        {L(
                          '当前会话已绑定飞书：飞书通道不支持交互渲染，仅 Web / 桌面端可见，飞书侧自动降级为文本摘要。',
                          'Bound to Feishu/Lark: interactive UI is not supported in Feishu/Lark (Web & Desktop only); Feishu/Lark receives a plain-text summary.'
                        )}
                      </div>
                    )}
                  </div>
                  <Switch
                    className="mt-0.5 shrink-0"
                    checked={plugin.enabled}
                    onChange={checked => handlePluginToggle(plugin, checked)}
                    aria-label={localized.name}
                  />
                </div>
              );
            })}
          </div>
        )
      };
      if (asPush) useMobileSheetStore.getState().pushSheet(frame);
      else useMobileSheetStore.getState().openSheet(frame);
    };

    const openPhoneCommandsPicker = (asPush = false) => {
      dismissEditorKeyboard();
      const frame = {
        id: 'phone-composer-commands',
        title: L('命令与 Skill', 'Commands & Skills'),
        detent: 'half' as const,
        testId: 'mobile-commands-sheet',
        content: (
          <div className="divide-y divide-zinc-200/70">
            {commands.map(cmd => (
              <button
                key={cmd.name}
                type="button"
                onClick={() => {
                  useMobileSheetStore.getState().closeSheet();
                  chooseCommand(cmd);
                }}
                className="flex min-h-[52px] w-full items-center gap-3 py-2 text-left active:bg-zinc-100"
              >
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-zinc-100 font-mono text-[14px] text-zinc-700">/</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[15px] font-medium text-zinc-900">/{cmd.name}</span>
                  {cmd.description && <span className="block truncate text-body text-zinc-500">{cmd.description}</span>}
                </span>
              </button>
            ))}
            {skills.map(skill => (
              <button
                key={skill.path}
                type="button"
                onClick={() => {
                  useMobileSheetStore.getState().closeSheet();
                  chooseSkill(skill.name);
                }}
                className="flex min-h-[52px] w-full items-center gap-3 py-2 text-left active:bg-zinc-100"
              >
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-zinc-100 text-zinc-600"><Sparkles size={16}/></span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[15px] font-medium text-zinc-900">{skill.name}</span>
                  {skill.description && <span className="block truncate text-body text-zinc-500">{skill.description}</span>}
                </span>
              </button>
            ))}
            {commands.length === 0 && skills.length === 0 && (
              <div className="py-6 text-center text-[14px] text-zinc-400">
                {L('暂无可用命令或 Skill', 'No commands or skills available')}
              </div>
            )}
          </div>
        )
      };
      if (asPush) useMobileSheetStore.getState().pushSheet(frame);
      else useMobileSheetStore.getState().openSheet(frame);
    };

    const openPhoneAddTray = () => {
      dismissEditorKeyboard();
      const trayItems: Array<{ id: string; label: string; icon: ReactNode; onTap: () => void; disabled?: boolean }> = [
        ...(showAgentControl ? [{
          id: 'agent',
          label: L('Agent', 'Agent'),
          icon: <AgentIcon agentId={activeAgentId} agentName={currentAgent?.name} size={20}/>,
          disabled: draftSubmitting || switchingAgent,
          onTap: () => openPhoneAgentPicker(true)
        }] : []),
        {
          id: 'model',
          label: L('模型', 'Model'),
          icon: <ModelVendorLogo modelId={activeModelId} modelName={modelName} agentHint={activeAgentId} size={20}/>,
          disabled: liveModelSwitchDisabled,
          onTap: () => openPhoneCascadePicker(true, 'model')
        },
        ...(showReasoningControl ? [{
          id: 'reasoning',
          label: L('思考深度', 'Reasoning'),
          icon: <BrainCircuit size={20} strokeWidth={1.75}/>,
          disabled: liveReasoningSwitchDisabled,
          onTap: () => openPhoneReasoningPicker(true)
        }] : []),
        {
          id: 'file',
          label: L('文件', 'File'),
          icon: <Paperclip size={20} strokeWidth={1.75}/>,
          onTap: () => {
            useMobileSheetStore.getState().closeSheet();
            imageInput.current?.click();
          }
        },
        {
          id: 'commands',
          label: L('指令 / Skill', 'Commands'),
          icon: <span className="font-mono text-heading">/</span>,
          onTap: () => openPhoneCommandsPicker(true)
        },
        ...(showTopRightSuperagent ? [{
          id: 'superagent',
          label: superagentActive ? `SuperAgent · ${superagentStatusShort}` : 'SuperAgent',
          icon: <Zap size={20} strokeWidth={1.75} className={superagentActive ? 'text-accent' : undefined}/>,
          disabled: draftSubmitting || switchingOrchestrator,
          onTap: () => openPhoneSuperagentPicker(true)
        }] : []),
        ...(effectiveOutputPlugins.length > 0 ? [{
          id: 'plugins',
          label: L(`插件 ${enabledPluginCount}`, `Plugins ${enabledPluginCount}`),
          icon: <Puzzle size={20} strokeWidth={1.75}/>,
          onTap: () => openPhonePluginsPicker(true)
        }] : []),
        {
          id: 'editor-mode',
          label: phoneEditorMode === 'plain' ? L('富文本', 'Rich text') : L('纯文本', 'Plain text'),
          icon: <FileText size={20} strokeWidth={1.75}/>,
          onTap: () => {
            toggleEditorMode();
            useMobileSheetStore.getState().closeSheet();
          }
        }
      ];

      useMobileSheetStore.getState().openSheet({
        id: 'phone-add-tray',
        title: L('输入设置', 'Input Settings'),
        testId: 'mobile-add-tray-sheet',
        content: (
          <div className="space-y-3">
            {(!draft && onToggleVoice) && (
              <div className="grid grid-cols-2 gap-2 pt-1">
                <button
                  type="button"
                  data-testid="mobile-tray-voice"
                  onClick={() => {
                    useMobileSheetStore.getState().closeSheet();
                    onToggleVoice();
                  }}
                  className="ui-press flex h-11 items-center justify-center gap-2 rounded-xl border border-zinc-200 bg-white text-body font-medium text-zinc-900 active:bg-zinc-100"
                >
                  <AudioLines size={16} strokeWidth={1.75}/>
                  <span>{voiceOpen ? L('收起语音', 'Hide Voice') : L('语音输入', 'Voice')}</span>
                </button>
                <button
                  type="button"
                  data-testid="mobile-tray-commands-quick"
                  onClick={() => openPhoneCommandsPicker(true)}
                  className="ui-press flex h-11 items-center justify-center gap-2 rounded-xl border border-zinc-200 bg-white text-body font-medium text-zinc-900 active:bg-zinc-100"
                >
                  <Sparkles size={16} strokeWidth={1.75}/>
                  <span>{L('指令与技能', 'Commands')}</span>
                </button>
              </div>
            )}
            <div className="grid grid-cols-4 gap-x-2 gap-y-4 py-1">
              {trayItems.map(item => (
                <button
                  key={item.id}
                  type="button"
                  disabled={item.disabled}
                  data-testid={`mobile-tray-${item.id}`}
                  onClick={item.onTap}
                  className="flex min-w-0 flex-col items-center gap-1.5 text-caption text-zinc-700 disabled:opacity-40"
                >
                  <span className="grid h-12 w-12 place-items-center rounded-xl bg-zinc-100 text-zinc-900 active:bg-zinc-200">
                    {item.icon}
                  </span>
                  <span className="w-full truncate px-0.5 text-center leading-tight">{item.label}</span>
                </button>
              ))}
            </div>
            <div className="border-t border-zinc-200 pt-3">
              <div className="text-caption text-zinc-400">{L('当前配置', 'Current')}</div>
              <div className="mt-1 flex items-center gap-2.5 text-body text-zinc-900">
                <ModelVendorLogo modelId={activeModelId} modelName={modelName} agentHint={activeAgentId} size={18}/>
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">
                    {showAgentControl && currentAgent?.name ? `${currentAgent.name} · ${modelDisplay}` : modelDisplay}
                  </div>
                  {(showReasoningControl || effectiveOutputPlugins.length > 0) && (
                    <div className="truncate text-caption text-zinc-500">
                      {showReasoningControl && effectiveOutputPlugins.length > 0
                        ? L(`思考深度 ${reasoningTriggerDisplay} · 插件 ${enabledPluginCount} 个启用`, `Reasoning ${reasoningTriggerDisplay} · ${enabledPluginCount} plugins`)
                        : showReasoningControl
                          ? L(`思考深度 ${reasoningTriggerDisplay}`, `Reasoning ${reasoningTriggerDisplay}`)
                          : L(`插件 ${enabledPluginCount} 个启用`, `${enabledPluginCount} plugins`)}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )
      });
    };

    const inlineSlashMaxH = typeof window !== 'undefined'
      ? Math.max(140, Math.min(280, Math.round((window.visualViewport?.height ?? window.innerHeight) - 210)))
      : 220;

    return (
      <div
        data-testid="phone-composer-wrap"
        className={draft || embedded ? 'w-full' : 'shrink-0 bg-canvas px-2.5 pb-2 pt-1.5'}
      >
        <div className="mx-auto w-full max-w-[760px]">
          {aboveSlot && <div className="mb-1.5">{aboveSlot}</div>}
          {!draft && <QueuedTasks tasks={queuedTasks} cancellingTaskId={cancellingTaskId} steeringTaskId={steeringTaskId} editingTaskId={editingTaskId} outputPluginRegistry={outputPluginRegistry} onCancel={onCancelQueued} onSteer={onSteerQueued} onEdit={onEditQueued}/>}
          <div
            ref={cardRef}
            data-composer-card=""
            data-interrupting-send={interruptingSend ? '' : undefined}
            onFocusCapture={() => setPhoneFocused(true)}
            onBlurCapture={event => {
              const next = event.relatedTarget as Node | null;
              if (!next || !cardRef.current?.contains(next)) setPhoneFocused(false);
            }}
            onDrop={onDrop}
            onDragOver={onDragOver}
            className={`relative overflow-visible rounded-[20px] border bg-white shadow-1 transition-[border-color,box-shadow] duration-180 ${
              interruptingSend
                ? 'border-warning/40 ring-1 ring-warning/40'
                : 'border-zinc-200 focus-within:border-zinc-300 focus-within:shadow-2'
            }`}
          >
            {/* VisualViewport-clamped inline slash completion (fixes C3 — no 45dvh overflow under header) */}
            {query !== undefined && (visibleCommands.length > 0 || visibleSkills.length > 0) && (
              <div
                data-testid="composer-slash-menu"
                style={{ maxHeight: `${inlineSlashMaxH}px` }}
                className="absolute inset-x-0 bottom-[calc(100%+6px)] z-30 overflow-y-auto overscroll-contain rounded-xl bg-elevated p-1.5 shadow-2"
              >
                {visibleCommands.map(cmd => (
                  <button
                    key={cmd.name}
                    type="button"
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => chooseCommand(cmd)}
                    className="flex min-h-[44px] w-full items-center gap-2.5 rounded-xl px-2.5 text-left active:bg-zinc-100"
                  >
                    <span className="font-mono text-body font-semibold text-zinc-700">/{cmd.name}</span>
                    <span className="min-w-0 flex-1 truncate text-body text-zinc-500">{cmd.description}</span>
                  </button>
                ))}
                {visibleSkills.map(skill => (
                  <button
                    key={skill.path}
                    type="button"
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => chooseSkill(skill.name)}
                    className="flex min-h-[44px] w-full items-center gap-2.5 rounded-xl px-2.5 text-left active:bg-zinc-100"
                  >
                    <Sparkles size={14} className="shrink-0 text-zinc-400"/>
                    <span className="text-body font-medium text-zinc-800">{skill.name}</span>
                    <span className="min-w-0 flex-1 truncate text-body text-zinc-500">{skill.description}</span>
                  </button>
                ))}
              </div>
            )}

            {uploadError && (
              <div className="mx-3 mt-2 flex items-center gap-1.5 rounded-xl bg-red-50 px-2.5 py-1.5 text-body text-red-700">
                <AlertCircle size={13} className="shrink-0"/>
                <span className="min-w-0 flex-1 truncate">{uploadError}</span>
                <button type="button" onClick={() => setUploadError(undefined)} aria-label={L('关闭上传错误', 'Dismiss error')}>
                  <X size={13}/>
                </button>
              </div>
            )}

            {contextSlot && <div className="border-b border-zinc-200/70 px-1.5 pt-1">{contextSlot}</div>}

            {references.length > 0 && (
              <div className="flex flex-wrap gap-1.5 px-3 pt-2">
                {references.map(refItem => (
                  <span key={refItem.id} className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-zinc-100 px-2 py-1 text-body text-zinc-700">
                    <File size={12} className="shrink-0 text-zinc-400"/>
                    <span className="truncate font-mono">{refItem.label}</span>
                    <button
                      type="button"
                      onClick={() => onReferencesChange(cur => cur.filter(x => x.id !== refItem.id))}
                      aria-label={L(`移除 ${refItem.label}`, `Remove ${refItem.label}`)}
                      className="grid h-6 w-6 place-items-center text-zinc-400"
                    >
                      <X size={12}/>
                    </button>
                  </span>
                ))}
              </div>
            )}

            {/* Monochrome mobile Composer Header — 1:1 parity with Desktop (Plugins, SuperAgent, Engine) */}
            {showComposerHeader && (
              <div
                data-testid="phone-composer-header"
                className="flex h-8 min-w-0 items-center justify-between gap-1.5 border-b border-zinc-200/60 px-2.5 text-caption text-zinc-500"
              >
                <div className="flex min-w-0 items-center gap-1 overflow-hidden">
                  {showTopLeftPlugins && (
                    <button
                      type="button"
                      data-testid="phone-header-plugins"
                      data-state={enabledPluginCount > 0 ? 'on' : 'off'}
                      data-enabled-count={enabledPluginCount}
                      aria-label={pluginsTriggerTooltip}
                      disabled={sending}
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => openPhonePluginsPicker(false)}
                      className={`ui-press inline-flex h-6 shrink-0 items-center gap-1 rounded-md border px-1.5 text-caption transition-colors disabled:opacity-45 ${
                        enabledPluginCount > 0
                          ? 'border-accent/25 bg-accent/[0.08] text-zinc-900 active:bg-accent/[0.14]'
                          : 'border-transparent text-zinc-500 active:bg-zinc-100'
                      }`}
                    >
                      <Puzzle size={13} strokeWidth={1.8} className={`shrink-0 ${enabledPluginCount > 0 ? 'text-accent' : ''}`}/>
                      {enabledPluginCount > 0 && (
                        <span className="text-micro font-semibold tabular-nums text-zinc-900">{enabledPluginCount}</span>
                      )}
                      {overriddenPluginCount > 0 && (
                        <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-accent"/>
                      )}
                    </button>
                  )}
                  {showTopRightSuperagent && onOrchestratorModeChange && (
                    <button
                      type="button"
                      data-testid="phone-header-superagent"
                      data-orchestrator-mode={effectiveOrchestratorMode}
                      aria-label={superagentTooltip}
                      disabled={draftSubmitting || switchingOrchestrator}
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => openPhoneSuperagentPicker(false)}
                      className={`ui-press inline-flex h-6 shrink-0 items-center gap-1 rounded-md border px-1.5 text-caption transition-colors disabled:opacity-45 ${
                        superagentActive
                          ? 'border-accent/25 bg-accent/[0.08] text-zinc-900 active:bg-accent/[0.14]'
                          : 'border-transparent text-zinc-500 active:bg-zinc-100'
                      }`}
                    >
                      <Zap size={13} strokeWidth={1.8} className={`shrink-0 ${superagentActive ? 'text-accent' : ''}`}/>
                      {superagentActive && (
                        <span className="shrink-0 text-micro font-semibold text-zinc-800">{superagentStatusShort}</span>
                      )}
                    </button>
                  )}
                </div>
                <div className="flex shrink-0 items-center">
                  {showDraftEngineSelector ? (
                    <button
                      type="button"
                      data-testid="phone-header-engine"
                      data-engine={effectiveEngine}
                      disabled={draftSubmitting}
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => openPhoneEnginePicker(false)}
                      className="ui-press inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-zinc-200/90 bg-zinc-100/75 px-1.5 text-micro font-medium tracking-[0.02em] text-zinc-600 active:bg-zinc-200/70 disabled:opacity-45"
                    >
                      {effectiveEngine === 'herder'
                        ? <TerminalIcon size={11.5} strokeWidth={1.8} className="shrink-0"/>
                        : <Cpu size={11.5} strokeWidth={1.8} className="shrink-0"/>}
                      <span>{effectiveEngine === 'herder' ? 'Herdr' : 'ACPX'}</span>
                      <ChevronDown size={11} className="shrink-0 text-zinc-400"/>
                    </button>
                  ) : showSessionEngineBadge ? (
                    <span
                      data-testid="phone-header-engine-badge"
                      data-engine={effectiveEngine}
                      className="inline-flex h-6 select-none items-center gap-1 rounded-md border border-zinc-200/85 bg-zinc-100/70 px-1.5 text-micro font-medium tracking-[0.02em] text-zinc-600"
                    >
                      {effectiveEngine === 'herder'
                        ? <TerminalIcon size={11} strokeWidth={1.8} className="shrink-0 text-zinc-500"/>
                        : <Cpu size={11} strokeWidth={1.8} className="shrink-0 text-zinc-500"/>}
                      <span>{effectiveEngine === 'herder' ? 'Herdr' : 'ACPX'}</span>
                    </span>
                  ) : null}
                </div>
              </div>
            )}

            {renderUploadingRows(true)}

            {/* Editor row */}
            <div className="min-w-0 px-2.5 pt-2">
              <ComposerEditor
                ref={node => { editor.current = node; if (externalEditorRef) externalEditorRef.current = node; }}
                mode={phoneEditorMode}
                hasTopBar={showComposerHeader}
                enterInsertsNewline={true}
                value={value}
                ariaLabel={L('消息', 'Message')}
                placeholder={placeholder ?? (superagentActive ? <SuperagentPlaceholder mode={effectiveOrchestratorMode} draft={Boolean(draft)}/> : L('给 Agent 发消息，输入 / 使用命令', 'Message Agent, type / for commands'))}
                onChange={next => onChange(next)}
                onCaretChange={setBeforeCaret}
                onContentChange={setEditorHasContent}
                onKeydown={keyboard}
                compositionGuard={compositionGuard}
                onCompositionEnd={() => applyPendingEditorModeSwitch(true)}
                onFiles={files => { for (const file of files) void uploadFile(file); }}
              />
            </div>

            {aiUndo?.canUndo && (
              <div className="mx-2.5 mb-1 flex items-center justify-end">
                <AiUndoCapsule undoDepth={aiUndo.undoDepth} lastLabel={aiUndo.lastLabel} undoing={aiUndo.undoing} onUndo={aiUndo.undo} onDismiss={aiUndo.clearUndo}/>
              </div>
            )}

            {/* Mobile single-row toolbar: [📎] [Logo Model · Effort ⌄] ... [✨] [🎙] [⚙︎] [↑] */}
            <div className="flex min-w-0 items-center gap-1 px-1.5 pb-1.5 pt-0.5">
              <button
                type="button"
                data-testid="phone-composer-attach-btn"
                disabled={draftSubmitting}
                onClick={() => imageInput.current?.click()}
                aria-label={L('上传文件', 'Upload File')}
                className="grid h-9 w-9 shrink-0 place-items-center rounded-xl text-zinc-500 active:bg-zinc-100 disabled:opacity-40"
              >
                {hasPendingUploads ? <RefreshCw size={17} strokeWidth={1.75} className="animate-spin"/> : <Paperclip size={17} strokeWidth={1.75}/>}
              </button>
              <input
                ref={imageInput}
                type="file"
                multiple
                className="hidden"
                onChange={event => {
                  const files = event.target.files;
                  if (files) {
                    for (const file of files) void uploadFile(file);
                  }
                  event.target.value = '';
                }}
              />
              {!lockedTarget && !alwaysShowPhoneChips && (
                <button
                  type="button"
                  data-testid="phone-chip-model"
                  data-cascade-levels={String(cascadeLayout.levelCount)}
                  data-has-reasoning={cascadeLayout.hasReasoningLevel ? 'true' : 'false'}
                  data-state={liveModelSwitchDisabled ? 'locked' : modelChipState}
                  data-warning={hasModelWarning ? 'true' : undefined}
                  disabled={(liveModelSwitchDisabled && !showAgentControl) || draftSubmitting}
                  aria-busy={switchingModel || modelCatalogLoading || undefined}
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => openPhoneCascadePicker(false, 'model')}
                  className="inline-flex h-8 min-w-0 flex-1 max-w-[186px] items-center gap-1.5 rounded-lg border border-zinc-200/80 bg-zinc-50/70 px-2 text-caption text-zinc-700 active:bg-zinc-200 disabled:opacity-45"
                >
                  <ModelVendorLogo modelId={activeModelId} modelName={modelName} agentHint={activeAgentId} size={14} className="shrink-0"/>
                  <span className="min-w-0 truncate font-medium">{modelCompactDisplay}</span>
                  {showReasoningControl && reasoningTriggerDisplay && (
                    <span
                      data-testid="phone-chip-reasoning-label"
                      data-reasoning-level={String(reasoningTierLevel)}
                      className="ui-reasoning-badge inline-flex h-[19px] max-w-[76px] shrink-0 items-center gap-1 rounded-full px-1.5 text-micro leading-none"
                    >
                      <ReasoningEffortBars
                        effortId={activeReasoningId}
                        effortLabel={reasoningTriggerDisplay}
                        active={reasoningTierLevel >= 3}
                        compact
                      />
                      <span className={`truncate ${reasoningTierLevel === 4 ? 'ui-reasoning-extra-text' : ''}`}>{reasoningTriggerDisplay}</span>
                    </span>
                  )}
                  {hasModelWarning && !switchingModel && !modelCatalogLoading && (
                    <span aria-hidden="true" data-testid="composer-model-warning-dot" className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning"/>
                  )}
                  <ChevronDown size={12} strokeWidth={1.75} className="shrink-0 text-zinc-400"/>
                </button>
              )}
              <div className="ml-auto flex shrink-0 items-center gap-0.5">
                <AiTextAssistControl
                  mode="message_polish"
                  variant="icon"
                  size="xs"
                  popoverSide="top"
                  popoverAlign="end"
                  value={value}
                  getValue={() => composerSubmitValue(editor.current?.getValue(), value)}
                  onChange={applyComposerAiText}
                  context={resolvedComposerAiContext}
                  resetKey={`${sessionId}:${submitEpoch}`}
                  hideInlineUndo
                  onUndoStateChange={handleAiUndoState}
                  onFlash={composerFlash.triggerFlash}
                  disabled={sending}
                  ariaLabel={L("AI 润色或帮写消息", "AI polish or draft message")}
                  testId="phone-composer-ai-assist"
                />
                {!draft && onToggleVoice && (
                  <button
                    type="button"
                    data-testid="phone-composer-voice-toggle"
                    data-voice-enabled={voiceEnabled ? 'true' : 'false'}
                    aria-pressed={voiceEnabled && voiceOpen}
                    aria-label={voiceOpen ? L('收起语音条', 'Hide voice bar') : L('语音输入', 'Voice input')}
                    onClick={onToggleVoice}
                    className={`grid h-9 w-9 shrink-0 place-items-center rounded-xl transition-colors active:bg-zinc-100 ${
                      voiceEnabled && (voiceOpen || voiceSpeaking)
                        ? 'bg-zinc-100 text-zinc-900'
                        : voiceEnabled
                          ? 'text-zinc-500'
                          : 'text-zinc-400'
                    }`}
                  >
                    {voiceEnabled && voiceSpeaking
                      ? <span className="ui-voice-bars" data-active="true" aria-hidden="true"><i/><i/><i/></span>
                      : <AudioLines size={17} strokeWidth={1.75}/>}
                  </button>
                )}
                <button
                  type="button"
                  data-testid="phone-composer-add-btn"
                  data-state={hasCustomizedTools ? 'customized' : 'default'}
                  disabled={draftSubmitting}
                  onClick={openPhoneAddTray}
                  aria-label={L('输入设置', 'Input Settings')}
                  className="relative grid h-9 w-9 shrink-0 place-items-center rounded-xl text-zinc-500 active:bg-zinc-100 disabled:opacity-40"
                >
                  <Settings2 size={17} strokeWidth={1.75}/>
                  {hasCustomizedTools && (
                    <span aria-hidden="true" className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-accent"/>
                  )}
                </button>
                {interruptingSend ? (
                  <button
                    type="button"
                    disabled
                    aria-busy="true"
                    aria-label={L('正在打断并发送', 'Interrupting & sending')}
                    className="grid h-9 w-9 shrink-0 cursor-wait place-items-center rounded-full bg-amber-100 text-warning"
                  >
                    <Spinner size={14} label={L('正在打断', 'Interrupting')}/>
                  </button>
                ) : showInterruptButton ? (
                  <button
                    type="button"
                    data-testid="phone-composer-stop-btn"
                    onClick={onInterrupt}
                    aria-label={sshHost ? L('主动取消远端任务（关闭本地 AgentDock 不会中断）', 'Cancel remote task (closing local AgentDock keeps it running)') : L('中断当前任务', 'Stop current task')}
                    className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-accent text-accent-fg active:scale-95"
                  >
                    <Square size={14} fill="currentColor"/>
                  </button>
                ) : (
                  <HoverTooltip content={sendTooltip} side="top">
                    <span className="inline-flex shrink-0">
                      <button
                        type="button"
                        data-testid="phone-composer-send-btn"
                        data-blocked-reason={hasPendingUploads ? 'uploading' : undefined}
                        disabled={!canSend}
                        onClick={() => {
                          if (!canSend) return;
                          setSubmitEpoch(epoch => epoch + 1);
                          onSubmit(composerSubmitValue(editor.current?.getValue(), value));
                        }}
                        aria-label={sendLabel}
                        className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-accent text-accent-fg active:scale-95 disabled:cursor-not-allowed disabled:bg-zinc-200 disabled:text-zinc-400"
                      >
                        <ArrowUp size={16} strokeWidth={2}/>
                      </button>
                    </span>
                  </HoverTooltip>
                )}
              </div>
            </div>

            {/* Embedded steward cascade chips (3-chip wrap mode for MobileStewardPage) */}
            {alwaysShowPhoneChips && !lockedTarget && (() => {
              const compactCascadeChips = true;
              const chipSizeClass = 'h-7 max-w-full min-w-0 gap-1 px-2.5 text-caption';
              const showCommandsChip = false;
              return (
                <div
                  data-testid="phone-composer-chips"
                  data-layout={compactCascadeChips ? 'wrap' : 'scroll'}
                  className={
                    compactCascadeChips
                      ? 'flex flex-wrap items-center gap-1.5 px-2.5 pb-2.5 pt-0.5'
                      : 'ui-phone-chips-scroll no-scrollbar flex items-center gap-1.5 overflow-x-auto pl-2.5 pr-6 pb-2.5 pt-0.5'
                  }
                >
                  {showAgentControl && (
                    <button
                      type="button"
                      data-testid="phone-chip-agent"
                      data-state={agentChipState}
                      disabled={draftSubmitting || switchingAgent}
                      aria-busy={switchingAgent || undefined}
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => openPhoneAgentPicker(false)}
                      className={`inline-flex items-center rounded-full bg-zinc-100 font-medium text-zinc-800 active:bg-zinc-200 disabled:opacity-45 ${chipSizeClass}`}
                    >
                      {switchingAgent
                        ? <Spinner size={12} label={L('正在切换 Agent', 'Switching Agent')} className="shrink-0 text-sky-600"/>
                        : !compactCascadeChips && agentJustSwitched
                          ? <Check size={12} className="shrink-0 text-emerald-600"/>
                          : <AgentIcon agentId={activeAgentId} agentName={currentAgent?.name} size={compactCascadeChips ? 13 : 14}/>}
                      <span className={compactCascadeChips ? 'max-w-[148px] truncate' : 'max-w-[132px] truncate'}>{agentDisplay}</span>
                      <ChevronDown size={compactCascadeChips ? 11 : 12} className="shrink-0 text-zinc-400"/>
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid="phone-chip-model"
                    data-state={liveModelSwitchDisabled ? 'locked' : modelChipState}
                    data-warning={hasModelWarning ? 'true' : undefined}
                    disabled={liveModelSwitchDisabled || draftSubmitting}
                    aria-busy={switchingModel || modelCatalogLoading || undefined}
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => openPhoneModelPicker(false)}
                    className={`inline-flex items-center rounded-full bg-zinc-100 text-zinc-700 active:bg-zinc-200 disabled:opacity-45 ${chipSizeClass}`}
                  >
                    {switchingModel
                      ? <Spinner size={12} label={L('正在切换模型', 'Switching model')} className="shrink-0 text-sky-600"/>
                      : modelCatalogLoading
                        ? <Spinner size={12} label={L('正在读取模型列表', 'Loading models')} className="shrink-0 text-zinc-400"/>
                        : <ModelVendorLogo modelId={activeModelId} modelName={modelName} agentHint={activeAgentId} size={13} className="shrink-0"/>}
                    <span className={compactCascadeChips ? 'max-w-[152px] truncate' : 'max-w-[140px] truncate'}>{modelCompactDisplay}</span>
                    {hasModelWarning && !switchingModel && !modelCatalogLoading && (
                      <span aria-hidden="true" data-testid="composer-model-warning-dot" className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning"/>
                    )}
                    <ChevronDown size={compactCascadeChips ? 11 : 12} className="shrink-0 text-zinc-400"/>
                  </button>
                  {showReasoningControl && (
                    <button
                      type="button"
                      data-testid="phone-chip-reasoning"
                      data-state={liveReasoningSwitchDisabled ? 'locked' : reasoningChipState}
                      disabled={liveReasoningSwitchDisabled || draftSubmitting}
                      aria-busy={switchingReasoningEffort || reasoningCatalogLoading || undefined}
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => openPhoneReasoningPicker(false)}
                      className={`inline-flex items-center rounded-full bg-zinc-100 text-zinc-700 active:bg-zinc-200 disabled:opacity-45 ${chipSizeClass}`}
                    >
                      {switchingReasoningEffort
                        ? <Spinner size={12} label={L('正在切换思考深度', 'Switching reasoning effort')} className="shrink-0 text-sky-600"/>
                        : reasoningCatalogLoading
                          ? <Spinner size={12} label={L('正在读取思考深度', 'Loading reasoning effort')} className="shrink-0 text-zinc-400"/>
                          : !compactCascadeChips && reasoningJustSwitched
                            ? <Check size={12} className="shrink-0 text-emerald-600"/>
                            : !compactCascadeChips
                              ? <BrainCircuit size={13} className="shrink-0 text-zinc-500"/>
                              : null}
                      <span className={compactCascadeChips ? 'max-w-[104px] truncate' : undefined}>{reasoningTriggerDisplay}</span>
                      <ChevronDown size={compactCascadeChips ? 11 : 12} className="shrink-0 text-zinc-400"/>
                    </button>
                  )}
                  {effectiveOutputPlugins.length > 0 && (
                    <button
                      type="button"
                      data-testid="phone-chip-plugins"
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => openPhonePluginsPicker(false)}
                      className={`inline-flex items-center rounded-full bg-zinc-100 text-zinc-700 active:bg-zinc-200 ${chipSizeClass}`}
                    >
                      <Puzzle size={13} className="text-zinc-500"/>
                      <span>{L(`插件 ${enabledPluginCount}`, `Plugins ${enabledPluginCount}`)}</span>
                    </button>
                  )}
                  {showCommandsChip && (
                    <button
                      type="button"
                      data-testid="phone-chip-commands"
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => openPhoneCommandsPicker(false)}
                      className={`inline-flex items-center rounded-full bg-zinc-100 text-zinc-700 active:bg-zinc-200 ${chipSizeClass}`}
                    >
                      <span className="font-mono text-zinc-500">/</span>
                      <span>{L('指令', 'Commands')}</span>
                    </button>
                  )}
                </div>
              );
            })()}
          </div>
        </div>
      </div>
    );
  }

  return <div className={draft || embedded ? 'w-full' : 'bg-gradient-to-t from-canvas via-canvas to-transparent px-3 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3 sm:px-8 sm:pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:pt-7'}><div className="mx-auto w-full max-w-[760px]">
    {aboveSlot && <div className="relative h-0"><div className="pointer-events-none absolute inset-x-0 bottom-0 z-10">{aboveSlot}</div></div>}
    {!draft && <QueuedTasks tasks={queuedTasks} cancellingTaskId={cancellingTaskId} steeringTaskId={steeringTaskId} editingTaskId={editingTaskId} outputPluginRegistry={outputPluginRegistry} onCancel={onCancelQueued} onSteer={onSteerQueued} onEdit={onEditQueued}/>}
    <div ref={cardRef} data-composer-card="" onDrop={onDrop} onDragOver={onDragOver} data-interrupting-send={interruptingSend ? '' : undefined} data-submitting={draftSubmitting ? '' : undefined} aria-busy={draftSubmitting || undefined} className={`relative rounded-[20px] border bg-white p-1.5 shadow-1 transition-[border-color,box-shadow,background-color] duration-180 ease-out sm:p-2 ${interruptingSend ? 'border-warning/40 ring-1 ring-warning/40' : draftSubmitting ? 'border-zinc-300 ring-1 ring-zinc-300/60' : 'border-zinc-200 hover:border-zinc-300 focus-within:border-zinc-300 focus-within:shadow-2'} ${queuedTasks.length ? 'rounded-t-xl' : ''} ${composerFlash.flashClass}`}>
      {!useMobileSheet && (embedded && typeof document !== 'undefined' ? (
        createPortal(
          <ExitGate open={anyPanelOpen} ms={150}>
            {isCascadePanel ? (
              <ComposerCascadePopover
                popoverRef={popover}
                anchorRef={cardRef}
                embedded={true}
                popoverPlacement={popoverPlacement}
                hasAgentLevel={cascadeLayout.hasAgentLevel}
                hasReasoningLevel={cascadeLayout.hasReasoningLevel}
                pickerProps={cascadePickerCommonProps}
              />
            ) : (
              <div
                ref={popover}
                data-placement={popoverPlacement}
                data-popover-align={panel === 'engine' || panel === 'superagent' || panel === 'tools' ? 'end' : 'start'}
                style={embeddedPopoverRect ? {
                  position: 'fixed',
                  left: `${embeddedPopoverRect.left}px`,
                  bottom: `${embeddedPopoverRect.bottom}px`,
                  width: `${embeddedPopoverRect.width}px`,
                  maxHeight: `${embeddedPopoverRect.maxHeight}px`,
                  zIndex: 85
                } : { position: 'fixed', left: '-9999px', bottom: '0px', zIndex: 85 }}
                className="ui-popover flex flex-col overflow-hidden rounded-xl bg-elevated shadow-2"
              >
                {panelContent}
              </div>
            )}
          </ExitGate>,
          document.body
        )
      ) : (
        <ExitGate open={anyPanelOpen} ms={150}>
          {isCascadePanel ? (
            <ComposerCascadePopover
              popoverRef={popover}
              anchorRef={cardRef}
              embedded={false}
              popoverPlacement={popoverPlacement}
              hasAgentLevel={cascadeLayout.hasAgentLevel}
              hasReasoningLevel={cascadeLayout.hasReasoningLevel}
              pickerProps={cascadePickerCommonProps}
            />
          ) : (
            <div ref={popover} data-placement={popoverPlacement} data-popover-align={panel === 'engine' || panel === 'superagent' || panel === 'tools' ? 'end' : 'start'} style={panel === 'plugins' && pluginsPopoverPlacement.maxHeight ? { maxHeight: `${pluginsPopoverPlacement.maxHeight}px` } : panel === 'superagent' && superagentPopoverPlacement.maxHeight ? { maxHeight: `${superagentPopoverPlacement.maxHeight}px` } : undefined} className={`ui-popover absolute z-40 flex w-full max-w-full flex-col overflow-hidden rounded-xl border border-zinc-200/80 bg-elevated shadow-2 ${isPluginsDown || isSuperagentDown ? 'top-[2.5rem] sm:top-[2.625rem]' : 'bottom-[calc(100%+8px)]'} ${(panel === 'plugins' && !isPluginsDown) || (panel === 'superagent' && !isSuperagentDown) ? 'ui-popover-up' : ''} ${panel === 'tools' ? 'right-0 sm:right-1 sm:w-[240px]' : panel === 'engine' ? 'right-0 sm:right-1 sm:w-[360px]' : panel === 'superagent' ? 'right-0 sm:right-1 sm:w-[316px]' : panel === 'plugins' ? 'left-0 sm:left-1 sm:w-[min(440px,100%)]' : 'left-0 sm:left-2 sm:w-[min(460px,100%)]'}`}>
              {panelContent}
            </div>
          )}
        </ExitGate>
      ))}
      {mobileSheetPortal}
      {showComposerHeader && (
        <div
          data-testid="composer-top-bar"
          className="mb-1 flex h-8 items-center justify-between gap-2 border-b border-zinc-200/60 px-1.5 text-caption text-zinc-500"
        >
          <div className="flex min-w-0 items-center gap-1">
            {showTopLeftPlugins && (
              <HoverTooltip content={panel === 'plugins' ? undefined : pluginsTriggerTooltip} side="top">
                <button
                  type="button"
                  data-composer-panel-trigger
                  data-testid="composer-output-plugins-trigger"
                  data-state={enabledPluginCount > 0 ? 'on' : 'off'}
                  data-enabled-count={enabledPluginCount}
                  data-override-count={overriddenPluginCount}
                  aria-haspopup="dialog"
                  aria-expanded={panel === 'plugins'}
                  aria-busy={pluginsBusy || undefined}
                  aria-label={pluginsTriggerTooltip}
                  disabled={sending}
                  onPointerDown={handleTriggerPointerDown}
                  onClick={() => toggleComposerPanel('plugins')}
                  className={`ui-press inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md border px-2 text-caption transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                    panel === 'plugins'
                      ? 'border-accent/40 bg-accent/[0.14] text-zinc-900'
                      : enabledPluginCount > 0
                        ? 'border-accent/25 bg-accent/[0.08] text-zinc-900 hover:border-accent/40 hover:bg-accent/[0.13]'
                        : 'border-transparent text-zinc-500 hover:border-zinc-200/75 hover:bg-zinc-100/80 hover:text-zinc-900'
                  }`}
                >
                  <Puzzle
                    key={pluginsJustSwitched ? `plugins-${enabledPluginCount}` : 'plugins-idle'}
                    size={13.5}
                    strokeWidth={1.85}
                    className={`shrink-0 ${enabledPluginCount > 0 ? 'text-accent' : ''} ${pluginsJustSwitched ? 'ui-icon-pop' : ''}`}
                  />
                  {enabledPluginCount > 0 && (
                    <span data-testid="composer-output-plugins-count" className="text-micro font-semibold tabular-nums text-zinc-900">
                      {enabledPluginCount}
                    </span>
                  )}
                  {overriddenPluginCount > 0 && (
                    <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-accent"/>
                  )}
                </button>
              </HoverTooltip>
            )}
            {showTopRightSuperagent && onOrchestratorModeChange && (
              <HoverTooltip content={panel === 'superagent' ? undefined : superagentTooltip} side="top">
                <button
                  type="button"
                  data-composer-panel-trigger
                  data-testid="composer-superagent-trigger"
                  data-orchestrator-mode={effectiveOrchestratorMode}
                  aria-haspopup="menu"
                  aria-expanded={panel === 'superagent'}
                  aria-busy={switchingOrchestrator || undefined}
                  aria-label={superagentTooltip}
                  disabled={draftSubmitting || switchingOrchestrator}
                  onPointerDown={handleTriggerPointerDown}
                  onClick={() => toggleComposerPanel('superagent')}
                  className={`ui-press inline-flex h-6 shrink-0 items-center gap-1 rounded-md border px-1.5 text-caption transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                    panel === 'superagent'
                      ? 'border-accent/40 bg-accent/[0.14] text-zinc-900'
                      : superagentActive
                        ? 'border-accent/25 bg-accent/[0.08] text-zinc-900 hover:border-accent/40 hover:bg-accent/[0.13]'
                        : 'border-transparent text-zinc-500 hover:border-zinc-200/75 hover:bg-zinc-100/80 hover:text-zinc-900'
                  }`}
                >
                  {switchingOrchestrator ? (
                    <Spinner size={12} label={L('切换 SuperAgent 模式中', 'Updating SuperAgent mode')} className="shrink-0 text-zinc-500"/>
                  ) : (
                    <Zap size={13.5} strokeWidth={1.85} className={`shrink-0 ${superagentActive ? 'text-accent' : ''}`}/>
                  )}
                  {superagentActive && (
                    <span className="text-micro font-semibold text-zinc-800">{superagentStatusShort}</span>
                  )}
                </button>
              </HoverTooltip>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {showDraftEngineSelector ? (
              <button
                type="button"
                data-composer-panel-trigger
                data-testid="composer-engine-trigger"
                data-engine={effectiveEngine}
                data-herder-available={herderAvailable ? 'true' : 'false'}
                aria-haspopup="dialog"
                aria-expanded={panel === 'engine'}
                disabled={draftSubmitting}
                onPointerDown={handleTriggerPointerDown}
                onClick={() => toggleComposerPanel('engine')}
                className={`ui-press inline-flex h-6 shrink-0 items-center gap-1 rounded-md border px-2 text-micro font-medium tracking-[0.02em] transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                  panel === 'engine'
                    ? 'border-zinc-300 bg-zinc-100 text-zinc-900'
                    : 'border-zinc-200/90 bg-zinc-100/75 text-zinc-600 hover:border-zinc-300 hover:bg-zinc-100 hover:text-zinc-900'
                }`}
              >
                {effectiveEngine === 'herder'
                  ? <TerminalIcon size={12} strokeWidth={1.8} className="shrink-0"/>
                  : <Cpu size={12} strokeWidth={1.8} className="shrink-0"/>}
                <span>{effectiveEngine === 'herder' ? 'Herdr' : 'ACPX'}</span>
                {effectiveEngine === 'herder' && !herderAvailable && (
                  <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-warning"/>
                )}
                <ChevronDown size={11} className="shrink-0 text-zinc-400"/>
              </button>
            ) : showSessionEngineBadge ? (
              <HoverTooltip
                content={
                  effectiveEngine === 'herder'
                    ? L('当前会话以 Herdr 引擎运行（创建后固定）', 'This session runs on Herdr (fixed on creation)')
                    : L('当前会话以 ACPX 引擎运行（创建后固定）', 'This session runs on ACPX (fixed on creation)')
                }
                side="top"
              >
                <span
                  data-testid="composer-session-engine-badge"
                  data-engine={effectiveEngine}
                  className="inline-flex h-6 select-none items-center gap-1 rounded-md border border-zinc-200/85 bg-zinc-100/70 px-2 text-micro font-medium tracking-[0.02em] text-zinc-600"
                >
                  {effectiveEngine === 'herder'
                    ? <TerminalIcon size={11.5} strokeWidth={1.8} className="shrink-0 text-zinc-500"/>
                    : <Cpu size={11.5} strokeWidth={1.8} className="shrink-0 text-zinc-500"/>}
                  <span>{effectiveEngine === 'herder' ? 'Herdr' : 'ACPX'}</span>
                </span>
              </HoverTooltip>
            ) : null}
          </div>
        </div>
      )}
      {uploadError && <div className="ui-status-banner-in mx-2.5 mb-1 flex items-center gap-1.5 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-caption text-danger"><AlertCircle size={14} strokeWidth={1.75} className="shrink-0"/><span className="min-w-0 flex-1 truncate" title={uploadError}>{uploadError}</span><button type="button" onClick={() => setUploadError(undefined)} aria-label={L("关闭上传错误提示", "Dismiss upload error")} className="shrink-0 text-danger/70 hover:text-danger"><X size={14} strokeWidth={1.75}/></button></div>}
      {contextSlot}
      {quotedText && <div data-testid="composer-quote-bar" className="ui-status-banner-in mx-1.5 mb-1 mt-0.5 flex items-start gap-2 rounded-xl border border-zinc-200 bg-zinc-50 px-2.5 py-2 text-caption text-zinc-600">
        <span aria-hidden="true" className="mt-0.5 w-[2.5px] shrink-0 self-stretch rounded-full bg-zinc-400"/>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1 text-micro text-zinc-400"><CornerDownRight size={14} strokeWidth={1.75} className="shrink-0"/><span>{L("引用回复", "Quoted Reply")}</span></div>
          <p className="mt-0.5 line-clamp-2 whitespace-pre-wrap break-words text-caption text-zinc-700" title={quotedText}>{quotedText}</p>
        </div>
        {onClearQuote && <button type="button" data-testid="composer-quote-clear" onClick={onClearQuote} aria-label={L("取消引用", "Remove quote")} className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-200 hover:text-zinc-800"><X size={14} strokeWidth={1.75}/></button>}
      </div>}
      {paperQuote && <div data-testid="composer-paper-quote-bar" className="ui-status-banner-in mx-1.5 mb-1 mt-0.5 flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-2.5 py-2 text-caption text-zinc-700">
        <span aria-hidden="true" className="mt-0.5 w-[2.5px] shrink-0 self-stretch rounded-full bg-warning"/>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-micro text-warning">
            <BookOpen size={14} strokeWidth={1.75} className="shrink-0"/>
            <span className="truncate">{paperQuote.title}</span>
            <span className="shrink-0 rounded-md bg-amber-100 px-1.5 py-px text-micro tabular-nums text-warning">
              {L(`第 ${paperQuote.page} 页`, `p.${paperQuote.page}`)}
            </span>
          </div>
          <p className="mt-0.5 line-clamp-2 whitespace-pre-wrap break-words text-caption text-zinc-700" title={paperQuote.quote}>{paperQuote.quote}</p>
        </div>
        {onClearPaperQuote && <button type="button" data-testid="composer-paper-quote-clear" onClick={onClearPaperQuote} aria-label={L("取消论文引用", "Remove paper quote")} className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-amber-100 hover:text-zinc-800"><X size={14} strokeWidth={1.75}/></button>}
      </div>}
      {references.length > 0 && <div className="flex flex-wrap gap-1.5 px-2.5 pb-1.5 pt-1">{references.map(reference => {
        const isPdfRef = reference.kind === 'file' && isPdfFilePath(reference.value) && Boolean(sessionId);
        return <span key={reference.id} className="flex max-w-full items-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-caption text-zinc-600">
          {isPdfRef && paperReadingAllowed ? (
            <HoverTooltip content={L("在副屏阅读模式中打开此 PDF", "Open this PDF in Reading Mode")} side="top">
              <button
                type="button"
                data-testid="composer-pdf-chip"
                onClick={() => useDockStore.getState().openPaperReader({
                  sessionId: sessionId!,
                  filePath: reference.value,
                  title: reference.label.replace(/\.pdf$/i, '')
                })}
                className="flex min-w-0 items-center gap-1.5 text-left font-medium text-zinc-800 hover:underline"
              >
                <BookOpen size={14} strokeWidth={1.75} className="shrink-0"/>
                <span className="truncate font-mono">{reference.label}</span>
              </button>
            </HoverTooltip>
          ) : isPdfRef ? (
            <span
              data-testid="composer-pdf-chip-disabled"
              title={L('分享链接不支持打开 PDF', 'Share links cannot open PDFs')}
              className="flex min-w-0 items-center gap-1.5 text-left font-medium opacity-80"
            >
              <BookOpen size={14} strokeWidth={1.75} className="shrink-0"/>
              <span className="truncate font-mono">{reference.label}</span>
            </span>
          ) : (
            <>
              {reference.kind === 'image' ? (reference.url ? <img src={reference.url} alt={reference.label} className="h-5 w-5 rounded object-cover" /> : <ImageIcon size={14} strokeWidth={1.75}/>) : reference.kind === 'file' ? <File size={14} strokeWidth={1.75}/> : <Sparkles size={14} strokeWidth={1.75}/>}
              <span className="truncate font-mono">{reference.label}</span>
            </>
          )}
          <button type="button" disabled={draftSubmitting} onClick={() => onReferencesChange(current => current.filter(item => item.id !== reference.id))} aria-label={L(`移除引用 ${reference.label}`, `Remove reference ${reference.label}`)} className="text-zinc-400 hover:text-zinc-800 disabled:cursor-not-allowed disabled:opacity-45"><X size={14} strokeWidth={1.75}/></button>
        </span>;
      })}</div>}
      {renderUploadingRows(false)}
      <div className={draftSubmitting ? 'pointer-events-none opacity-75 transition-opacity duration-150' : undefined}>
        <ComposerEditor ref={node => { editor.current = node; if (externalEditorRef) externalEditorRef.current = node; }} mode={editorMode} hasTopBar={showComposerHeader} enterInsertsNewline={sendShortcut !== 'enter'} value={value} ariaLabel={L("消息", "Message")} placeholder={paperQuote ? (sendShortcut === 'mod-enter' ? L(`输入你的问题，或直接按 ${modKeyLabelText}+Enter 翻译并解释这段内容…`, `Ask a question, or press ${modKeyLabelText}+Enter to translate & explain…`) : sendShortcut === 'button-only' ? L("输入你的问题，或直接点击发送按钮翻译并解释这段内容…", "Ask a question, or click Send to translate & explain…") : L("输入你的问题，或直接按 Enter 翻译并解释这段内容…", "Ask a question, or press Enter to translate & explain…")) : (placeholder ?? (superagentActive ? <SuperagentPlaceholder mode={effectiveOrchestratorMode} draft={Boolean(draft)}/> : L('给 Agent 发消息，输入 / 使用命令', 'Message Agent, type / for commands')))} onChange={next => { onChange(next); if (panel !== 'models' && panel !== 'reasoning' && panel !== 'agent' && panel !== 'engine' && panel !== 'superagent' && panel !== 'systemPrompt' && panel !== 'plugins' && panel !== 'tools') setPanel(undefined); }} onCaretChange={setBeforeCaret} onContentChange={setEditorHasContent} onKeydown={keyboard} compositionGuard={compositionGuard} onCompositionEnd={() => applyPendingEditorModeSwitch(true)} onFiles={files => { for (const file of files) void uploadFile(file); }}/>
      </div>
      {aiUndo?.canUndo && <div className="mx-1.5 mb-1 flex items-center justify-end">
        <AiUndoCapsule undoDepth={aiUndo.undoDepth} lastLabel={aiUndo.lastLabel} undoing={aiUndo.undoing} onUndo={aiUndo.undo} onDismiss={aiUndo.clearUndo}/>
      </div>}
      <div data-testid="composer-bottom-bar" data-wrap-selectors={!lockedTarget ? 'true' : undefined} className="mt-1 flex min-w-0 flex-nowrap items-center gap-1 px-1 pb-0.5 pt-1 sm:mt-0 sm:pt-0">
        <HoverTooltip content={hasPendingUploads ? L("附件上传中，可继续添加或取消", "Uploading attachments — add more or cancel") : L("上传文件", "Upload File")} side="top">
          <button type="button" data-testid="composer-attach-trigger" disabled={draftSubmitting} onPointerDown={handleTriggerPointerDown} onClick={() => imageInput.current?.click()} className="ui-press grid h-8 w-8 shrink-0 place-items-center rounded-lg text-zinc-500 touch-manipulation hover:bg-zinc-100 hover:text-zinc-900 disabled:cursor-not-allowed disabled:opacity-45" aria-label={L("上传文件", "Upload File")}>{hasPendingUploads ? <RefreshCw size={16} strokeWidth={1.75} className="animate-spin"/> : <Paperclip size={16} strokeWidth={1.75}/>}</button>
        </HoverTooltip>
        <input ref={imageInput} type="file" multiple className="hidden" onChange={event => { const files = event.target.files; if (files) { for (const file of files) void uploadFile(file); } event.target.value = ''; }}/>
        {lockedTarget ? (
          <div className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">{lockedTarget}</div>
        ) : (
          <div data-composer-selectors="true" className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            <div
              data-testid="composer-model-capsule"
              data-cascade-levels={String(cascadeLayout.levelCount)}
              data-has-reasoning={cascadeLayout.hasReasoningLevel ? 'true' : 'false'}
              className={`inline-flex h-8 min-w-0 shrink items-center overflow-hidden rounded-lg border transition-colors ${
                isCascadePanel
                  ? 'border-zinc-300 bg-zinc-100 text-zinc-900'
                  : 'border-zinc-200/80 bg-zinc-50/60 hover:border-zinc-300 hover:bg-zinc-100/70'
              }`}
            >
              {showAgentControl && (
                <button
                  type="button"
                  data-composer-panel-trigger
                  data-testid="composer-agent-trigger"
                  data-state={agentChipState}
                  disabled={draftSubmitting || switchingAgent}
                  aria-haspopup="dialog"
                  aria-expanded={isCascadePanel}
                  aria-busy={switchingAgent || undefined}
                  onPointerDown={handleTriggerPointerDown}
                  onClick={() => toggleComposerPanel('agent', () => setModelQuery(''))}
                  title={agentTitle}
                  className={`ui-press flex h-full min-w-0 shrink-0 items-center gap-1.5 pl-2 pr-1 text-body transition-colors touch-manipulation disabled:cursor-not-allowed disabled:opacity-45 ${embedded ? 'max-w-[132px]' : 'max-w-[132px] sm:max-w-[200px]'} ${switchingAgent ? 'ui-chip-loading' : agentJustSwitched ? 'ui-chip-saved' : 'text-zinc-600 hover:text-zinc-900'}`}
                >
                  {switchingAgent ? <Spinner size={13} label={L("正在切换 Agent", "Switching Agent")} className="shrink-0 text-info"/> : agentJustSwitched ? <Check key="agent-saved" size={13} strokeWidth={1.75} className="ui-icon-pop shrink-0 text-success"/> : <AgentIcon agentId={activeAgentId} agentName={currentAgent?.name} size={14}/>}
                  <span className="truncate">{agentDisplay}</span>
                  <span aria-hidden="true" className="ml-0.5 text-zinc-300">/</span>
                </button>
              )}
              <HoverTooltip content={liveModelSwitchDisabled ? modelSwitchDisabledTooltip : (!isCascadePanel && hasModelWarning ? modelWarningTooltip : undefined)} side="top">
                <button
                  type="button"
                  data-composer-panel-trigger
                  data-testid="composer-model-trigger"
                  data-state={liveModelSwitchDisabled ? 'locked' : modelChipState}
                  data-warning={hasModelWarning ? 'true' : undefined}
                  disabled={liveModelSwitchDisabled || draftSubmitting}
                  aria-haspopup="dialog"
                  aria-expanded={isCascadePanel}
                  aria-busy={switchingModel || modelCatalogLoading || undefined}
                  onPointerDown={handleTriggerPointerDown}
                  onClick={() => { if (liveModelSwitchDisabled || draftSubmitting) return; toggleComposerPanel('models', () => setModelQuery('')); }}
                  title={liveModelSwitchDisabled || (!isCascadePanel && hasModelWarning) ? undefined : (showReasoningControl && reasoningTriggerDisplay ? `${modelTitle} · ${reasoningTitle}` : modelTitle)}
                  className={`ui-press flex h-full min-w-0 max-w-[260px] shrink items-center gap-1.5 text-body transition-colors touch-manipulation disabled:cursor-not-allowed disabled:opacity-55 sm:max-w-[22rem] ${showAgentControl ? 'pl-1 pr-2' : 'px-2.5'} ${liveModelSwitchDisabled ? 'text-zinc-400' : switchingModel ? 'ui-chip-loading' : modelJustSwitched ? 'ui-chip-saved' : 'text-zinc-700 hover:text-zinc-900'}`}
                >
                  {switchingModel ? (
                    <Spinner size={14} label={L("正在切换模型", "Switching model")} className="shrink-0 text-info"/>
                  ) : modelCatalogLoading ? (
                    <Spinner size={14} label={L("正在读取模型列表", "Loading models")} className="shrink-0 text-zinc-400"/>
                  ) : modelJustSwitched ? (
                    <Check key="model-saved" size={14} strokeWidth={1.75} className="ui-icon-pop shrink-0 text-success"/>
                  ) : (
                    <ModelVendorLogo
                      modelId={activeModelId}
                      modelName={modelName}
                      agentHint={activeAgentId}
                      size={15}
                      className="shrink-0"
                    />
                  )}
                  <span className="max-w-[204px] truncate font-medium sm:hidden">{modelCompactDisplay}</span>
                  <span className="hidden max-w-[16rem] truncate font-medium sm:inline sm:max-w-[16rem]">{modelDisplay}</span>
                  {showReasoningControl && reasoningTriggerDisplay && (
                    <span
                      data-testid="composer-reasoning-trigger"
                      data-state={liveReasoningSwitchDisabled ? 'locked' : reasoningChipState}
                      data-reasoning-level={String(reasoningTierLevel)}
                      aria-busy={switchingReasoningEffort || reasoningCatalogLoading || undefined}
                      className={`ui-reasoning-badge inline-flex h-[20px] max-w-[152px] shrink-0 items-center gap-1 rounded-full px-2 text-micro leading-none sm:max-w-[10rem] ${
                        switchingReasoningEffort
                          ? 'ui-chip-loading border border-zinc-200 bg-zinc-100 text-info'
                          : reasoningJustSwitched
                            ? 'ui-chip-saved border border-zinc-200 bg-zinc-100 text-success'
                            : ''
                      }`}
                    >
                      {switchingReasoningEffort ? (
                        <Spinner size={10} label={L("正在切换思考深度", "Switching reasoning effort")} className="shrink-0 text-info"/>
                      ) : (
                        <ReasoningEffortBars
                          effortId={activeReasoningId}
                          effortLabel={reasoningTriggerDisplay}
                          active={reasoningTierLevel >= 3}
                          compact
                        />
                      )}
                      <span
                        className={`truncate ${
                          !switchingReasoningEffort && !reasoningJustSwitched && reasoningTierLevel === 4
                            ? 'ui-reasoning-extra-text'
                            : ''
                        }`}
                      >
                        {reasoningTriggerDisplay}
                      </span>
                    </span>
                  )}
                  {hasModelWarning && !switchingModel && !modelCatalogLoading && (
                    <span aria-hidden="true" data-testid="composer-model-warning-dot" className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning"/>
                  )}
                  <ChevronDown size={13} strokeWidth={1.75} className={`ml-0.5 shrink-0 text-zinc-400 transition-transform duration-150 ${isCascadePanel ? 'rotate-180' : ''}`}/>
                </button>
              </HoverTooltip>
            </div>
            {draft && (
              <button
                type="button"
                data-composer-panel-trigger
                data-testid="composer-workspace-trigger"
                disabled={draftSubmitting}
                onPointerDown={handleTriggerPointerDown}
                onClick={() => toggleComposerPanel('workspace', () => setWsDraft(''))}
                title={workspacePath || L("工作目录", "Workspace")}
                className={`ui-press flex h-8 min-w-0 max-w-[132px] shrink-0 items-center gap-1.5 rounded-lg px-2 text-body touch-manipulation hover:bg-zinc-100 hover:text-zinc-900 disabled:cursor-not-allowed disabled:opacity-45 ${panel === 'workspace' ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-600'}`}
              >
                <Folder size={14} strokeWidth={1.75} className="shrink-0"/>
                <span className="truncate">{workspaceLabel}</span>
              </button>
            )}
          </div>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <HoverTooltip content={panel === 'tools' ? undefined : L('输入偏好', 'Input Preferences')} side="top">
            <button
              type="button"
              data-composer-panel-trigger
              data-testid="composer-tools-trigger"
              data-state={hasCustomizedTools ? 'customized' : 'default'}
              aria-haspopup="dialog"
              aria-expanded={panel === 'tools'}
              aria-label={L('输入偏好', 'Input Preferences')}
              disabled={draftSubmitting || sending}
              onPointerDown={handleTriggerPointerDown}
              onClick={() => toggleComposerPanel('tools')}
              className={`ui-press relative grid h-8 w-8 shrink-0 place-items-center rounded-lg transition-colors touch-manipulation disabled:cursor-not-allowed disabled:opacity-45 ${panel === 'tools' ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900'}`}
            >
              <Settings2 size={16} strokeWidth={1.75}/>
              {hasCustomizedTools && (
                <span
                  aria-hidden="true"
                  data-testid="composer-tools-dot"
                  className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-accent"
                />
              )}
            </button>
          </HoverTooltip>
          <AiTextAssistControl
            mode="message_polish"
            variant="icon"
            size="sm"
            popoverSide="top"
            popoverAlign="end"
            value={value}
            getValue={() => composerSubmitValue(editor.current?.getValue(), value)}
            onChange={applyComposerAiText}
            context={resolvedComposerAiContext}
            resetKey={`${sessionId}:${submitEpoch}`}
            hideInlineUndo
            onUndoStateChange={handleAiUndoState}
            onFlash={composerFlash.triggerFlash}
            disabled={sending}
            ariaLabel={L("AI 润色或帮写消息", "AI polish or draft message")}
            testId="composer-ai-assist"
          />
          {!draft && onToggleVoice && (
            <HoverTooltip
              content={
                !voiceEnabled
                  ? L("打开语音条（支持一键下载内置模型）", "Open voice bar (1-click built-in model setup)")
                  : voiceOpen
                    ? L("收起语音条", "Hide voice bar")
                    : L("打开语音对话条", "Open voice bar")
              }
              side="top"
            >
              <button
                type="button"
                data-testid="composer-voice-toggle"
                data-voice-enabled={voiceEnabled ? 'true' : 'false'}
                aria-pressed={voiceEnabled && voiceOpen}
                aria-label={
                  !voiceEnabled
                    ? L("开启语音对话", "Enable Voice Conversation")
                    : voiceOpen
                      ? L("收起语音条", "Hide voice bar")
                      : L("打开语音对话条", "Open voice bar")
                }
                onClick={onToggleVoice}
                className={`ui-press grid h-8 w-8 shrink-0 place-items-center rounded-lg transition-colors touch-manipulation ${
                  voiceEnabled && (voiceOpen || voiceSpeaking)
                    ? 'bg-zinc-100 text-zinc-900'
                    : voiceEnabled
                      ? 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900'
                      : 'text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700'
                }`}
              >
                {voiceEnabled && voiceSpeaking
                  ? <span className="ui-voice-bars" data-active="true" aria-hidden="true"><i/><i/><i/></span>
                  : <AudioLines size={16} strokeWidth={1.75}/>}
              </button>
            </HoverTooltip>
          )}
          {showSendModeToggle && (
            <HoverTooltip content={modeOpen ? undefined : L(`发送方式：${mode === 'interrupt' ? '打断并发送' : '排队发送'}`, `Send mode: ${mode === 'interrupt' ? 'Interrupt & Send' : 'Queue'}`)} side="top">
              <button
                type="button"
                data-testid="composer-send-mode-toggle"
                disabled={sending}
                onPointerDown={handleTriggerPointerDown}
                onClick={() => setModeOpen(open => !open)}
                aria-label={L(`发送方式：${mode === 'interrupt' ? '打断并发送' : '排队发送'}`, `Send mode: ${mode === 'interrupt' ? 'Interrupt & Send' : 'Queue'}`)}
                aria-haspopup="menu"
                aria-expanded={modeOpen}
                className={`ui-press inline-flex h-8 shrink-0 items-center gap-0.5 rounded-lg px-1.5 text-body font-medium touch-manipulation disabled:opacity-50 ${mode === 'interrupt' ? 'bg-amber-50 text-warning' : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900'}`}
              >
                {mode === 'interrupt' ? <Zap size={15} strokeWidth={1.75}/> : <ListEnd size={15} strokeWidth={1.75}/>}
                <ChevronDown size={11} strokeWidth={1.75} className={`text-zinc-400 transition-transform duration-150 ${modeOpen ? 'rotate-180' : ''}`}/>
              </button>
            </HoverTooltip>
          )}
          <ExitGate open={showSendModeToggle && modeOpen} ms={150}><div role="menu" data-placement="top" className="ui-popover absolute bottom-12 right-4 z-40 w-52 rounded-xl bg-elevated p-1.5 shadow-2"><button type="button" role="menuitemradio" aria-checked={mode === 'queue'} onClick={() => { onModeChange('queue'); setModeOpen(false); }} className="ui-press flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-body hover:bg-zinc-100"><ListEnd size={14} strokeWidth={1.75}/><span className="flex-1 text-left">{L("排队发送", "Queue Message")}</span>{mode === 'queue' && <Check size={14} strokeWidth={1.75} className="ui-icon-pop"/>}</button><button type="button" role="menuitemradio" aria-checked={mode === 'interrupt'} onClick={() => { onModeChange('interrupt'); setModeOpen(false); }} className="ui-press flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-body hover:bg-zinc-100"><Zap size={14} strokeWidth={1.75}/><span className="flex-1 text-left">{L("打断并发送", "Interrupt & Send")}</span>{mode === 'interrupt' && <Check size={14} strokeWidth={1.75} className="ui-icon-pop"/>}</button></div></ExitGate>
          {interruptingSend
            ? <button type="button" disabled aria-busy="true" aria-label={L("正在打断并发送", "Interrupting & sending")} className="inline-flex h-8 shrink-0 cursor-wait items-center gap-1.5 whitespace-nowrap rounded-full bg-amber-100 px-3 text-body font-medium text-warning"><Spinner size={14} label={L("正在打断", "Interrupting")}/><span>{L("正在打断…", "Interrupting…")}</span></button>
            : draftSubmitting
              ? <button type="button" disabled aria-busy="true" data-testid="composer-submit-loading" aria-label={sendingLabel ?? L("正在创建会话并发送", "Creating session and sending")} className="inline-flex h-8 shrink-0 cursor-wait items-center gap-1.5 whitespace-nowrap rounded-full bg-accent px-3 text-body font-medium text-accent-fg opacity-90"><Spinner size={14} label={sendingLabel ?? L("创建中…", "Creating…")} className="opacity-95"/><span>{sendingLabel ?? L("创建中…", "Creating…")}</span></button>
              : showInterruptButton
                ? <button type="button" onClick={onInterrupt} aria-label={sshHost ? L('主动取消远端任务（关闭本地 AgentDock 不会中断）', 'Cancel remote task (closing local AgentDock keeps it running)') : L("中断当前任务", "Stop current task")} title={sshHost ? L('主动取消远端任务（关闭/重启本地 AgentDock 不会中断）', 'Cancel remote task (closing/restarting local AgentDock keeps it running)') : L("中断当前任务", "Stop current task")} className="ui-press grid h-8 w-8 place-items-center rounded-full bg-accent text-accent-fg touch-manipulation hover:bg-accent/90 active:scale-95"><Square size={14} fill="currentColor"/></button>
                : <HoverTooltip content={sendTooltip} side="top"><span className="inline-flex shrink-0"><button type="button" data-testid="composer-send-trigger" data-blocked-reason={hasPendingUploads ? 'uploading' : undefined} disabled={!canSend} onClick={() => { if (!canSend) return; setSubmitEpoch(epoch => epoch + 1); onSubmit(composerSubmitValue(editor.current?.getValue(), value)); }} aria-label={sendLabel} aria-keyshortcuts={sendShortcut === 'enter' ? 'Enter' : sendShortcut === 'mod-enter' ? (mac ? 'Meta+Enter' : 'Control+Enter') : undefined} className="ui-press grid h-8 w-8 place-items-center rounded-full bg-accent text-accent-fg touch-manipulation hover:bg-accent/90 active:scale-95 disabled:cursor-not-allowed disabled:bg-zinc-200 disabled:text-zinc-400 disabled:opacity-100"><ArrowUp size={16} strokeWidth={2}/></button></span></HoverTooltip>}
        </div>
      </div>
    </div></div></div>;
}
