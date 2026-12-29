import {
  useEffect,
  useId,
  useMemo,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent
} from 'react';
import {
  Bot,
  BrainCircuit,
  Check,
  ChevronRight,
  Plus,
  RefreshCw,
  Search,
  X
} from 'lucide-react';
import { formatModelDisplayId, type ExecutionEngineId } from '@agent-dock/agent-dock-shared';
import type { Agent, AgentModel } from './api';
import { AgentIcon } from './AgentIcon';
import {
  CASCADE_AGENT_DEFAULT_WIDTH,
  CASCADE_AGENT_MAX_WIDTH,
  CASCADE_AGENT_MIN_WIDTH,
  CASCADE_REASONING_DEFAULT_WIDTH,
  CASCADE_REASONING_MAX_WIDTH,
  CASCADE_REASONING_MIN_WIDTH,
  type CascadeResizeHandleKind
} from './composer-cascade-resize';
import { HoverTooltip } from './HoverTooltip';
import { useBi } from './i18n';
import { Spinner } from './Loaders';
import { ModelProbeWarningBanner } from './ModelProbeWarningBanner';
import { ModelVendorLogo } from './ModelVendorLogo';
import type { ModelReadiness } from './composer-utils';

export interface ComposerModelCascadePickerProps {
  /** 是否允许在第一列切换 Agent（草稿态为 true，已建会话态为 false） */
  showAgentColumn: boolean;
  agents: ReadonlyArray<Pick<Agent, 'id' | 'name'>>;
  activeAgentId?: string;
  switchingAgent: boolean;
  pendingAgentId?: string;
  onAgentChange?(agentId: string): void;
  models: readonly AgentModel[];
  modelQuery: string;
  onModelQueryChange(next: string): void;
  activeModelId?: string;
  switchingModel: boolean;
  pendingModel?: string;
  refreshingModels: boolean;
  allowCustomModel: boolean;
  effectiveEngine: ExecutionEngineId;
  modelReadiness: ModelReadiness;
  modelWarning?: string;
  modelWarningDetail?: string;
  onModelChange(modelId: string): void;
  onSaveExtraModel?(modelId: string): Promise<void> | void;
  savingExtraModel?: boolean;
  onRefreshModels(): void;
  /** 思考深度候选项：为空且非加载/切换中时，自动优雅降级（不渲染第三列 / 隐藏深度步骤） */
  reasoningEfforts: readonly AgentModel[];
  activeReasoningId?: string;
  switchingReasoningEffort: boolean;
  pendingReasoningEffort?: string;
  reasoningCatalogLoading: boolean;
  liveReasoningSwitchDisabled: boolean;
  onReasoningEffortChange(effort: string): void;
  onClose(): void;
  autoFocusSearch: boolean;
  mobileSheet?: boolean;
  /** 当外部 SheetHost 已经渲染顶栏标题与关闭按钮时，隐藏内部重复标题栏 */
  hideMobileHeader?: boolean;
  /** 初始高亮步（移动端步进或旧入口兼容） */
  initialStep?: 'agent' | 'model' | 'reasoning';
  /** 受控：桌面端当前 hover / 聚焦的模型 ID，供外层 Popover 实时同步 3/2/1 栏宽度 */
  focusedModelId?: string;
  onFocusedModelChange?(modelId: string | undefined): void;
  /** 桌面端 Agent 列当前宽度（px），默认 224px */
  agentColumnWidth?: number;
  /** 桌面端思考深度列当前宽度（px），默认 188px */
  reasoningColumnWidth?: number;
  /** 桌面端内部列分隔条的合法宽度区间，用于无障碍属性 */
  columnBounds?: {
    agentMin: number;
    agentMax: number;
    reasoningMin: number;
    reasoningMax: number;
  };
  /** 当前正在拖拽的手柄标识 */
  draggingHandle?: CascadeResizeHandleKind | null;
  onResizeHandlePointerDown?(handle: CascadeResizeHandleKind, event: ReactPointerEvent<HTMLDivElement>): void;
  onResizeHandleDoubleClick?(handle: CascadeResizeHandleKind): void;
  onResizeHandleKeyDown?(handle: CascadeResizeHandleKind, event: ReactKeyboardEvent<HTMLDivElement>): void;
}

type MobileStep = 'agent' | 'model' | 'reasoning';

function displayModelId(model: AgentModel): string {
  return model.displayId || formatModelDisplayId(model.id);
}

/** 统一解析思考深度视觉档位：1=低/关 · 2=中 · 3=高 · 4=极高/Extra/Max。 */
export function resolveReasoningEffortLevel(effortId?: string, effortLabel?: string): 1 | 2 | 3 | 4 {
  const norm = `${effortId ?? ''} ${effortLabel ?? ''}`.trim().toLowerCase();
  if (/xhigh|x-high|extra|max|ultra|extended|very|极高|超高/.test(norm)) return 4;
  if (/\bhigh\b|deep|高/.test(norm)) return 3;
  if (/med|mid|bal|norm|auto|def|std|standard|中/.test(norm)) return 2;
  return 1;
}

/** 根据思考深度档位返回 1-4 级视觉图标：1-3 级使用纤细阶梯柱，4 级（Extra/Max）切换为流光溢彩棱镜星芒。 */
export function ReasoningEffortBars({
  effortId,
  effortLabel,
  active = false,
  compact = false
}: {
  effortId?: string;
  effortLabel?: string;
  active?: boolean;
  compact?: boolean;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const level = resolveReasoningEffortLevel(effortId, effortLabel);

  if (level === 4) {
    const gradId = `re-prism-${uid}`;
    const size = compact ? 11 : 13;
    return (
      <span
        aria-hidden="true"
        data-testid="reasoning-effort-bars"
        data-level="4"
        data-variant="prismatic"
        className="ui-reasoning-sparkle inline-flex shrink-0 items-center justify-center"
      >
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className="shrink-0">
          <defs>
            <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="rgb(var(--reasoning-extra-1))"/>
              <stop offset="35%" stopColor="rgb(var(--reasoning-extra-2))"/>
              <stop offset="70%" stopColor="rgb(var(--reasoning-extra-3))"/>
              <stop offset="100%" stopColor="rgb(var(--reasoning-extra-4))"/>
            </linearGradient>
          </defs>
          <path
            d="M7.2 1.2C7.42 4.18 8.82 5.58 11.8 5.8C8.82 6.02 7.42 7.42 7.2 10.4C6.98 7.42 5.58 6.02 2.6 5.8C5.58 5.58 6.98 4.18 7.2 1.2Z"
            fill={`url(#${gradId})`}
          />
          <path
            d="M12.3 9.2C12.44 10.62 13.12 11.3 14.54 11.44C13.12 11.58 12.44 12.26 12.3 13.68C12.16 12.26 11.48 11.58 10.06 11.44C11.48 11.3 12.16 10.62 12.3 9.2Z"
            fill={`url(#${gradId})`}
            opacity="0.92"
          />
        </svg>
      </span>
    );
  }

  const filledClass = level === 3
    ? 'ui-reasoning-high-bar'
    : active
      ? 'bg-zinc-800'
      : level === 2
        ? 'bg-zinc-600'
        : 'bg-zinc-400';
  const emptyClass = 'bg-zinc-300/80';
  const barWidth = compact ? 'w-[1.75px]' : 'w-[2px]';
  const heights = compact ? ['3.5px', '6px', '9px'] : ['4px', '7px', '10px'];
  return (
    <span
      aria-hidden="true"
      data-testid="reasoning-effort-bars"
      data-level={String(level)}
      className={`inline-flex shrink-0 items-end justify-center gap-[1.5px] ${compact ? 'h-2.5 w-2.5' : 'h-3 w-3'}`}
    >
      <span className={`${barWidth} rounded-full ${level >= 1 ? filledClass : emptyClass}`} style={{ height: heights[0] }}/>
      <span className={`${barWidth} rounded-full ${level >= 2 ? filledClass : emptyClass}`} style={{ height: heights[1] }}/>
      <span className={`${barWidth} rounded-full ${level >= 3 ? filledClass : emptyClass}`} style={{ height: heights[2] }}/>
    </span>
  );
}

/**
 * 统一计算多级选择器的有效层级数与是否展示思考深度列：
 * - 无思考深度选项且非切换中时返回 `hasReasoningLevel: false`，绝不展示空列、空占位或冗余分隔条；
 * - 草稿态有思考深度 = 3 级（Agent → Model → Reasoning），无思考深度 = 2 级（Agent → Model）；
 * - 已建会话态有思考深度 = 2 级（Model → Reasoning），无思考深度 = 1 级（Model）。
 */
export function resolveCascadePickerLayout(input: {
  showAgentColumn: boolean;
  agentCount: number;
  reasoningEffortsCount: number;
  reasoningCatalogLoading: boolean;
  switchingReasoningEffort: boolean;
  liveReasoningSwitchDisabled: boolean;
}): {
  hasAgentLevel: boolean;
  hasReasoningLevel: boolean;
  levelCount: 1 | 2 | 3;
} {
  const hasAgentLevel = Boolean(input.showAgentColumn && input.agentCount > 0);
  const hasReasoningLevel = !input.liveReasoningSwitchDisabled && Boolean(
    input.reasoningEffortsCount > 0
    || input.switchingReasoningEffort
  );
  const levelCount = (1 + (hasAgentLevel ? 1 : 0) + (hasReasoningLevel ? 1 : 0)) as 1 | 2 | 3;
  return { hasAgentLevel, hasReasoningLevel, levelCount };
}

/**
 * 参考 Codex 的统一多级模型选择器（Agent → 模型 → 思考深度）：
 * - 桌面端在一个联动浮层里一站式完成选择；hover/选中模型时右侧联动思考深度，一键选完即收起；
 * - 无思考深度选项时（如 Claude Agent 或自定义模型）优雅降级为两级/单级，零空列零冗余分隔线；
 * - 移动端（<768px）以清晰步进面包屑在单个底部 Sheet 内完成多级联动，所有模型均附厂商 Logo。
 */
export function ComposerModelCascadePicker({
  showAgentColumn,
  agents,
  activeAgentId,
  switchingAgent,
  pendingAgentId,
  onAgentChange,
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
  reasoningEfforts,
  activeReasoningId,
  switchingReasoningEffort,
  pendingReasoningEffort,
  reasoningCatalogLoading,
  liveReasoningSwitchDisabled,
  onReasoningEffortChange,
  onClose,
  autoFocusSearch,
  mobileSheet = false,
  hideMobileHeader = false,
  initialStep,
  focusedModelId: controlledFocusedModelId,
  onFocusedModelChange,
  agentColumnWidth = CASCADE_AGENT_DEFAULT_WIDTH,
  reasoningColumnWidth = CASCADE_REASONING_DEFAULT_WIDTH,
  columnBounds,
  draggingHandle = null,
  onResizeHandlePointerDown,
  onResizeHandleDoubleClick,
  onResizeHandleKeyDown
}: ComposerModelCascadePickerProps) {
  const L = useBi();

  // 桌面端：记录当前 hover 或点选聚焦的模型，使右侧思考深度列实时联动（支持外层 Popover 受控同步栏宽）
  const [uncontrolledFocusedModelId, setUncontrolledFocusedModelId] = useState<string | undefined>(activeModelId);
  const focusedModelId = controlledFocusedModelId !== undefined ? controlledFocusedModelId : uncontrolledFocusedModelId;
  const setFocusedModelId = (nextId: string | undefined) => {
    setUncontrolledFocusedModelId(nextId);
    onFocusedModelChange?.(nextId);
  };
  useEffect(() => {
    setUncontrolledFocusedModelId(activeModelId);
    onFocusedModelChange?.(activeModelId);
  }, [activeModelId]);

  const activeModel = models.find(m => m.id === activeModelId);
  const focusedModel = models.find(m => m.id === focusedModelId) ?? activeModel;
  const effectiveReasoningEfforts = focusedModel?.reasoningEfforts !== undefined
    ? focusedModel.reasoningEfforts
    : reasoningEfforts;
  const canHoverPreviewReasoning = reasoningEfforts.length > 0 || models.some(m => (m.reasoningEfforts?.length ?? 0) > 0);

  const { hasAgentLevel, hasReasoningLevel, levelCount } = resolveCascadePickerLayout({
    showAgentColumn,
    agentCount: agents.length,
    reasoningEffortsCount: effectiveReasoningEfforts.length,
    reasoningCatalogLoading,
    switchingReasoningEffort,
    liveReasoningSwitchDisabled
  });

  // 移动端：单一 Sheet 内的步进步骤
  const resolveDefaultStep = (): MobileStep => {
    if (initialStep === 'agent' && hasAgentLevel) return 'agent';
    if (initialStep === 'reasoning' && hasReasoningLevel) return 'reasoning';
    return 'model';
  };
  const [mobileStep, setMobileStep] = useState<MobileStep>(resolveDefaultStep);
  useEffect(() => {
    if (mobileStep === 'agent' && !hasAgentLevel) setMobileStep('model');
    else if (mobileStep === 'reasoning' && !hasReasoningLevel) setMobileStep('model');
  }, [mobileStep, hasAgentLevel, hasReasoningLevel]);

  const trimmedQuery = modelQuery.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();
  const visibleModels = useMemo(() => {
    if (!normalizedQuery) return models;
    return models.filter(item => {
      const disp = displayModelId(item);
      return (
        item.name.toLowerCase().includes(normalizedQuery)
        || item.id.toLowerCase().includes(normalizedQuery)
        || disp.toLowerCase().includes(normalizedQuery)
      );
    });
  }, [models, normalizedQuery]);

  const activeAgent = agents.find(a => a.id === activeAgentId);
  const activeReasoning = effectiveReasoningEfforts.find(e => e.id === activeReasoningId);

  const queryMatchesExisting = Boolean(
    trimmedQuery
    && models.some(item => item.id.toLowerCase() === normalizedQuery || displayModelId(item).toLowerCase() === normalizedQuery)
  );
  const canApplyCustomModel = Boolean(allowCustomModel && trimmedQuery && !queryMatchesExisting);
  const customMatchesActive = Boolean(activeModelId && trimmedQuery && activeModelId.toLowerCase() === normalizedQuery);
  const activeModelDisplayId = activeModelId ? formatModelDisplayId(activeModelId) : undefined;
  const activeCustomModel = Boolean(activeModelId && !models.some(item => item.id === activeModelId));
  const activeModelAwaitingCatalog = Boolean(activeCustomModel && refreshingModels && models.length === 0);
  const hasModelWarning = Boolean(modelWarning?.trim() || modelWarningDetail?.trim());

  const applyCustomAndSave = (id: string) => {
    onModelChange(id);
    if (onSaveExtraModel) void onSaveExtraModel(id);
    onClose();
  };

  const handleSelectModelDesktop = (modelId: string) => {
    setFocusedModelId(modelId);
    if (modelId !== activeModelId) {
      onModelChange(modelId);
    }
    onClose();
  };

  const handleSelectReasoning = (effortId: string) => {
    if (focusedModelId && focusedModelId !== activeModelId) {
      onModelChange(focusedModelId);
    }
    onReasoningEffortChange(effortId);
    onClose();
  };

  const modelSearchBox = (
    <div className={`flex shrink-0 items-center gap-1.5 border-b border-zinc-200/70 ${mobileSheet ? 'px-3.5 py-2.5' : `h-11 pl-2.5 ${hasReasoningLevel ? 'pr-2.5' : 'pr-3.5'}`}`}>
      <Search size={mobileSheet ? 15 : 13} className="shrink-0 text-zinc-400"/>
      <input
        autoFocus={autoFocusSearch}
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
              onModelChange(trimmedQuery);
              onClose();
            }
          }
        }}
        placeholder={allowCustomModel ? L('搜索或输入自定义模型 ID', 'Search or enter custom model ID') : L('搜索模型', 'Search models')}
        aria-label={L('搜索模型', 'Search models')}
        data-testid="composer-model-search-input"
        spellCheck={false}
        className={`min-w-0 flex-1 rounded-lg border border-zinc-200 bg-white text-zinc-800 outline-none placeholder:text-zinc-400 focus:border-zinc-400 ${mobileSheet ? 'h-10 px-3 text-[16px]' : 'h-7 px-2 text-caption'}`}
      />
      {modelQuery && (
        <button
          type="button"
          onClick={() => onModelQueryChange('')}
          aria-label={L('清空模型搜索', 'Clear model search')}
          className="grid h-6 w-6 shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"
        >
          <X size={12}/>
        </button>
      )}
      <HoverTooltip content={refreshingModels ? L('正在刷新模型列表…', 'Refreshing models…') : L('刷新模型列表', 'Refresh models')} side="top">
        <button
          type="button"
          disabled={refreshingModels}
          onClick={onRefreshModels}
          aria-label={L('刷新模型列表', 'Refresh models')}
          className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-45"
        >
          <RefreshCw size={13} className={refreshingModels ? 'animate-spin' : ''}/>
        </button>
      </HoverTooltip>
    </div>
  );

  const renderModelList = (isMobile: boolean) => (
    <div className={`min-h-0 space-y-0.5 overflow-y-auto overscroll-contain ${isMobile ? 'flex-1 p-2.5' : 'flex-auto p-1.5'}`}>
      {canApplyCustomModel && (
        <div className="mb-1 flex flex-wrap items-center gap-1.5 rounded-xl border border-zinc-200 bg-zinc-50 p-1.5">
          <button
            type="button"
            disabled={customMatchesActive}
            data-testid="composer-custom-model-apply"
            onClick={() => {
              onModelChange(trimmedQuery);
              onClose();
            }}
            className={`ui-press flex min-w-0 flex-1 items-center gap-2 rounded-lg text-left text-zinc-800 hover:bg-zinc-100 disabled:cursor-default disabled:opacity-75 ${isMobile ? 'min-h-[44px] px-2.5 py-2 text-body' : 'px-2 py-1.5 text-caption'}`}
          >
            <ModelVendorLogo modelId={trimmedQuery} size={isMobile ? 16 : 15}/>
            <span className="min-w-0 flex-1 truncate font-mono">
              {customMatchesActive
                ? L(`当前使用：${trimmedQuery}`, `Active: ${trimmedQuery}`)
                : L(`使用模型 ID：${trimmedQuery}`, `Use model ID: ${trimmedQuery}`)}
            </span>
          </button>
          {onSaveExtraModel && (
            <button
              type="button"
              disabled={savingExtraModel}
              data-testid="composer-custom-model-save-extra"
              onClick={() => applyCustomAndSave(trimmedQuery)}
              className="ui-press inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2 text-micro font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50"
            >
              {savingExtraModel ? <Spinner size={10}/> : <Plus size={11}/>}
              <span>{L('存为常用', 'Save')}</span>
            </button>
          )}
        </div>
      )}

      {activeCustomModel && activeModelId && (
        <div
          data-testid="composer-active-custom-model"
          className={`mb-1 flex flex-wrap items-center gap-2 rounded-xl border border-zinc-200 bg-zinc-50 text-zinc-700 ${isMobile ? 'min-h-[46px] px-3 py-2 text-body' : 'rounded-lg px-2.5 py-1.5 text-caption'}`}
        >
          <ModelVendorLogo modelId={activeModelId} agentHint={activeAgentId} size={isMobile ? 16 : 15}/>
          <span className="min-w-0 flex-1 truncate font-mono" title={activeModelDisplayId}>{activeModelDisplayId}</span>
          <span className="shrink-0 rounded-full bg-zinc-200/75 px-1.5 py-px text-micro font-medium text-zinc-600">
            {activeModelAwaitingCatalog ? L('当前', 'Active') : L('自定义', 'Custom')}
          </span>
          {onSaveExtraModel && !activeModelAwaitingCatalog && (
            <button
              type="button"
              disabled={savingExtraModel}
              data-testid="composer-active-custom-model-save-extra"
              onClick={() => { void onSaveExtraModel(activeModelId); }}
              className="ui-press inline-flex h-6 shrink-0 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-1.5 text-micro font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50"
            >
              {savingExtraModel ? <Spinner size={10}/> : <Plus size={10}/>}
              <span>{L('存为常用', 'Save')}</span>
            </button>
          )}
        </div>
      )}

      {visibleModels.map(model => {
        const isSelected = model.id === activeModelId;
        const isFocused = !isMobile && canHoverPreviewReasoning && model.id === focusedModelId;
        const modelHasOwnReasoning = model.reasoningEfforts !== undefined
          ? model.reasoningEfforts.length > 0
          : hasReasoningLevel;
        const isPendingRow = switchingModel && model.id === pendingModel;
        const dispId = displayModelId(model);
        const showIdMeta = model.name !== dispId;
        return (
          <button
            key={model.id}
            type="button"
            data-testid="composer-model-option"
            data-model-id={model.id}
            data-selected={isSelected ? 'true' : undefined}
            onMouseEnter={() => {
              if (!isMobile && canHoverPreviewReasoning) setFocusedModelId(model.id);
            }}
            onClick={() => {
              if (isMobile) {
                if (model.id !== activeModelId) onModelChange(model.id);
                if (!liveReasoningSwitchDisabled && modelHasOwnReasoning) {
                  setFocusedModelId(model.id);
                  setMobileStep('reasoning');
                } else {
                  onClose();
                }
              } else {
                handleSelectModelDesktop(model.id);
              }
            }}
            className={`ui-press flex w-full items-center gap-2.5 text-left transition-colors ${
              isMobile
                ? `min-h-[48px] rounded-xl px-3 py-2 text-body ${isSelected ? 'bg-zinc-100 font-medium text-zinc-900' : 'text-zinc-800 active:bg-zinc-100'}`
                : `rounded-lg px-2 py-1.5 text-body ${isSelected || isFocused ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-700 hover:bg-zinc-100/80'}`
            }`}
          >
            <ModelVendorLogo
              modelId={model.id}
              modelName={model.name}
              agentHint={activeAgentId}
              size={isMobile ? 17 : 15}
            />
            <span className="min-w-0 flex-1">
              <span className={`block truncate ${isSelected ? 'font-medium text-zinc-900' : ''}`} title={model.name}>{model.name}</span>
              {showIdMeta && !isPendingRow && (
                <span className="block truncate font-mono text-micro text-zinc-400" title={dispId}>{dispId}</span>
              )}
            </span>
            {isPendingRow ? (
              <Spinner size={12} label={L('切换中', 'Switching')} className="shrink-0 text-info"/>
            ) : isSelected ? (
              <Check size={14} strokeWidth={2} className="shrink-0 text-accent"/>
            ) : !liveReasoningSwitchDisabled && modelHasOwnReasoning ? (
              <ChevronRight size={13} className="shrink-0 text-zinc-300"/>
            ) : null}
          </button>
        );
      })}

      {activeModelAwaitingCatalog && !visibleModels.length && (
        <div className="flex items-center justify-center gap-2 px-3 py-5 text-center text-caption text-zinc-500">
          <Spinner size={12} label={L('正在读取模型列表', 'Loading models')} className="text-zinc-400"/>
          <span>{L('正在读取可选模型…', 'Loading models…')}</span>
        </div>
      )}

      {!visibleModels.length && !canApplyCustomModel && !activeCustomModel && (
        (!hasModelWarning || Boolean(trimmedQuery) || (refreshingModels && effectiveEngine !== 'herder') || allowCustomModel) && (
          <div className={`mx-1 my-1 rounded-xl px-3 py-5 text-center text-caption ${modelReadiness.kind === 'blocked' ? 'bg-red-50 text-danger' : 'text-zinc-500'}`}>
            {trimmedQuery
              ? L('没有匹配的模型', 'No matching models')
              : refreshingModels && effectiveEngine !== 'herder'
                ? L('正在读取模型列表…', 'Loading available models…')
                : hasModelWarning
                  ? L('仍可在上方输入自定义模型 ID', 'You can still enter a custom model ID above')
                  : effectiveEngine === 'herder'
                    ? L('Herdr 模式下可直接输入任意模型 ID，或在 Agent 设置中补充常用模型', 'Herdr supports entering any model ID above or adding Extra Models in Agent Settings')
                    : modelReadiness.kind === 'ready'
                      ? (allowCustomModel
                          ? L('可在上方直接输入模型 ID，或在 Agent 设置中添加常用模型', 'Enter any model ID above or add Extra Models in Settings')
                          : L('当前 Agent 暂无可切换模型', 'No switchable models from Agent'))
                      : modelReadiness.reason}
          </div>
        )
      )}
    </div>
  );

  const renderReasoningList = (isMobile: boolean) => (
    <div
      data-testid="composer-cascade-reasoning-pane"
      style={isMobile ? undefined : { width: `${reasoningColumnWidth}px` }}
      className={isMobile ? 'min-h-0 flex-1 overflow-y-auto overscroll-contain p-2.5 space-y-1' : 'flex min-h-0 shrink-0 flex-col bg-zinc-50/40'}
    >
      {!isMobile && (
        <div className="flex h-11 shrink-0 items-center gap-1.5 border-b border-zinc-200/70 pl-3 pr-4">
          <BrainCircuit size={13} className="shrink-0 text-zinc-400"/>
          <span className="truncate text-caption font-medium text-zinc-600">{L('深度', 'Effort')}</span>
        </div>
      )}
      <div className={isMobile ? 'space-y-1' : 'min-h-0 flex-auto space-y-0.5 overflow-y-auto overscroll-contain p-1.5'}>
        {!isMobile && focusedModel && (
          <div className="mb-1 flex items-center gap-1.5 rounded-lg bg-zinc-100/70 px-2 py-1 text-micro text-zinc-500">
            <ModelVendorLogo modelId={focusedModel.id} modelName={focusedModel.name} agentHint={activeAgentId} size={13}/>
            <span className="min-w-0 flex-1 truncate" title={focusedModel.name}>{focusedModel.name}</span>
          </div>
        )}
        {effectiveReasoningEfforts.map(effort => {
          const isSelected = effort.id === activeReasoningId && (!focusedModelId || focusedModelId === activeModelId);
          const isPendingRow = switchingReasoningEffort && effort.id === pendingReasoningEffort;
          const effortLabel = effort.name || effort.id;
          const effortLevel = resolveReasoningEffortLevel(effort.id, effortLabel);
          const isExtraTier = effortLevel === 4;
          return (
            <button
              key={effort.id}
              type="button"
              data-testid={`composer-reasoning-option-${effort.id}`}
              data-selected={isSelected ? 'true' : undefined}
              data-reasoning-level={String(effortLevel)}
              onClick={() => handleSelectReasoning(effort.id)}
              className={`ui-press flex w-full items-center gap-2 text-left transition-colors ${
                isExtraTier
                  ? `ui-reasoning-option-extra ${isMobile ? 'min-h-[48px] rounded-xl px-3.5 py-2.5 text-body' : 'rounded-lg px-2.5 py-1.5 text-body'}`
                  : isMobile
                    ? `min-h-[48px] rounded-xl px-3.5 py-2.5 text-body ${isSelected ? 'bg-zinc-100 font-medium text-zinc-900' : 'text-zinc-800 active:bg-zinc-100'}`
                    : `rounded-lg px-2.5 py-1.5 text-body ${isSelected ? 'bg-zinc-100 font-medium text-zinc-900' : 'text-zinc-700 hover:bg-zinc-100/80'}`
              }`}
            >
              <ReasoningEffortBars effortId={effort.id} effortLabel={effortLabel} active={isSelected}/>
              <span className={`min-w-0 flex-1 truncate ${isExtraTier ? 'ui-reasoning-extra-text' : ''}`} title={effortLabel}>{effortLabel}</span>
              {isPendingRow ? (
                <Spinner size={12} label={L('切换中', 'Switching')} className="shrink-0 text-info"/>
              ) : isSelected ? (
                <Check size={14} strokeWidth={2} className={`shrink-0 ${effortLevel >= 3 ? 'ui-reasoning-high-check' : 'text-accent'}`}/>
              ) : null}
            </button>
          );
        })}
        {!effectiveReasoningEfforts.length && reasoningCatalogLoading && (
          <div className="flex items-center justify-center gap-1.5 px-2 py-6 text-caption text-zinc-400">
            <Spinner size={12} label={L('读取中', 'Loading')}/>
            <span>{L('读取中…', 'Loading…')}</span>
          </div>
        )}
      </div>
    </div>
  );

  const renderAgentList = (isMobile: boolean) => (
    <div
      data-testid="composer-cascade-agent-pane"
      style={isMobile ? undefined : { width: `${agentColumnWidth}px` }}
      className={isMobile ? 'min-h-0 flex-1 overflow-y-auto overscroll-contain p-2.5 space-y-1' : 'flex min-h-0 shrink-0 flex-col bg-zinc-50/40'}
    >
      {!isMobile && (
        <div className="flex h-11 shrink-0 items-center gap-1.5 border-b border-zinc-200/70 px-3">
          <Bot size={13} className="shrink-0 text-zinc-400"/>
          <span className="truncate text-caption font-medium text-zinc-600">Agent</span>
        </div>
      )}
      <div className={isMobile ? 'space-y-1' : 'min-h-0 flex-auto space-y-0.5 overflow-y-auto overscroll-contain p-1.5'}>
        {agents.map(agent => {
          const isSelected = agent.id === activeAgentId;
          const isPendingRow = switchingAgent && agent.id === pendingAgentId;
          return (
            <button
              key={agent.id}
              type="button"
              data-testid={`composer-agent-option-${agent.id}`}
              data-selected={isSelected ? 'true' : undefined}
              onClick={() => {
                if (!isSelected) onAgentChange?.(agent.id);
                if (isMobile) setMobileStep('model');
              }}
              className={`ui-press flex w-full items-center gap-2 text-left transition-colors ${
                isMobile
                  ? `min-h-[48px] rounded-xl px-3.5 py-2.5 text-body ${isSelected ? 'bg-zinc-100 font-medium text-zinc-900' : 'text-zinc-800 active:bg-zinc-100'}`
                  : `rounded-lg px-2 py-1.5 text-body ${isSelected ? 'bg-zinc-100 font-medium text-zinc-900' : 'text-zinc-700 hover:bg-zinc-100/80'}`
              }`}
            >
              <AgentIcon agentId={agent.id} agentName={agent.name} size={isMobile ? 18 : 15}/>
              <span className="min-w-0 flex-1 truncate" title={agent.name}>{agent.name}</span>
              {isPendingRow ? (
                <Spinner size={12} label={L('切换中', 'Switching')} className="shrink-0 text-info"/>
              ) : isSelected ? (
                <Check size={13} strokeWidth={2} className="shrink-0 text-accent"/>
              ) : (
                <ChevronRight size={12} className="shrink-0 text-zinc-300"/>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );

  // === 移动端（<768px）：单一底部 Sheet 内的多级步进面包屑 ===
  if (mobileSheet) {
    const showStepTabs = levelCount > 1;
    return (
      <div
        data-testid="composer-model-cascade-popover"
        data-cascade-levels={String(levelCount)}
        data-has-reasoning={hasReasoningLevel ? 'true' : 'false'}
        className="flex min-h-0 flex-1 flex-col"
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onClose();
          }
        }}
      >
        {!hideMobileHeader && (
          <div className="flex shrink-0 items-center gap-2 border-b border-zinc-200/70 px-4 py-2.5">
            <ModelVendorLogo modelId={activeModelId} modelName={activeModel?.name} agentHint={activeAgentId} size={16}/>
            <span className="min-w-0 flex-1 truncate text-title font-semibold text-zinc-900">
              {hasAgentLevel ? L('选择 Agent 与模型', 'Select Agent & Model') : hasReasoningLevel ? L('模型与思考深度', 'Model & Reasoning') : L('选择模型', 'Select Model')}
            </span>
            <button
              type="button"
              onClick={onClose}
              data-testid="composer-sheet-close"
              aria-label={L('关闭选择面板', 'Close picker')}
              className="grid h-9 w-9 shrink-0 place-items-center rounded-xl text-zinc-500 active:bg-zinc-100"
            >
              <X size={18}/>
            </button>
          </div>
        )}

        {showStepTabs && (
          <div
            data-testid="composer-cascade-mobile-steps"
            className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-zinc-200/60 bg-zinc-50/70 px-3.5 py-2"
          >
            {hasAgentLevel && (
              <>
                <button
                  type="button"
                  data-testid="composer-cascade-step-agent"
                  aria-current={mobileStep === 'agent' ? 'step' : undefined}
                  onClick={() => setMobileStep('agent')}
                  className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-caption font-medium transition-colors ${
                    mobileStep === 'agent' ? 'bg-white text-zinc-900 shadow-1' : 'text-zinc-500'
                  }`}
                >
                  <AgentIcon agentId={activeAgentId} agentName={activeAgent?.name} size={13}/>
                  <span className="max-w-[132px] truncate">{activeAgent?.name || 'Agent'}</span>
                </button>
                <ChevronRight size={12} className="shrink-0 text-zinc-300"/>
              </>
            )}
            <button
              type="button"
              data-testid="composer-cascade-step-model"
              aria-current={mobileStep === 'model' ? 'step' : undefined}
              onClick={() => setMobileStep('model')}
              className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-caption font-medium transition-colors ${
                mobileStep === 'model' ? 'bg-white text-zinc-900 shadow-1' : 'text-zinc-500'
              }`}
            >
              <ModelVendorLogo modelId={activeModelId} modelName={activeModel?.name} agentHint={activeAgentId} size={13}/>
              <span className="max-w-[148px] truncate">{activeModel?.name || activeModelDisplayId || L('模型', 'Model')}</span>
              {hasModelWarning && (
                <span aria-hidden="true" data-testid="composer-cascade-step-model-warning-dot" className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning"/>
              )}
            </button>
            {hasReasoningLevel && (
              <>
                <ChevronRight size={12} className="shrink-0 text-zinc-300"/>
                <button
                  type="button"
                  data-testid="composer-cascade-step-reasoning"
                  aria-current={mobileStep === 'reasoning' ? 'step' : undefined}
                  onClick={() => setMobileStep('reasoning')}
                  className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-caption font-medium transition-colors ${
                    mobileStep === 'reasoning' ? 'bg-white text-zinc-900 shadow-1' : 'text-zinc-500'
                  }`}
                >
                  <ReasoningEffortBars effortId={activeReasoningId} effortLabel={activeReasoning?.name || activeReasoningId} active={mobileStep === 'reasoning'}/>
                  <span className={`max-w-[96px] truncate ${resolveReasoningEffortLevel(activeReasoningId, activeReasoning?.name) === 4 ? 'ui-reasoning-extra-text' : ''}`}>{activeReasoning?.name || activeReasoningId || L('深度', 'Effort')}</span>
                </button>
              </>
            )}
          </div>
        )}

        {mobileStep === 'agent' && hasAgentLevel && renderAgentList(true)}
        {mobileStep === 'model' && (
          <div className="flex min-h-0 flex-1 flex-col">
            {modelSearchBox}
            <ModelProbeWarningBanner
              warning={modelWarning}
              warningDetail={modelWarningDetail}
              usingCachedModels={models.length > 0}
              refreshing={refreshingModels}
              onRetry={onRefreshModels}
              mobileSheet={true}
            />
            {renderModelList(true)}
          </div>
        )}
        {mobileStep === 'reasoning' && hasReasoningLevel && renderReasoningList(true)}
      </div>
    );
  }

  const renderColumnDivider = (handle: 'agent-col' | 'reasoning-col') => {
    const active = draggingHandle === handle;
    if (!onResizeHandlePointerDown) {
      return <div aria-hidden="true" className="w-px shrink-0 bg-zinc-200/70"/>;
    }
    const isAgentCol = handle === 'agent-col';
    const min = isAgentCol ? (columnBounds?.agentMin ?? CASCADE_AGENT_MIN_WIDTH) : (columnBounds?.reasoningMin ?? CASCADE_REASONING_MIN_WIDTH);
    const max = isAgentCol ? (columnBounds?.agentMax ?? CASCADE_AGENT_MAX_WIDTH) : (columnBounds?.reasoningMax ?? CASCADE_REASONING_MAX_WIDTH);
    const now = isAgentCol ? agentColumnWidth : reasoningColumnWidth;
    const label = isAgentCol
      ? L('拖拽调整 Agent 列宽度，双击恢复默认', 'Drag to resize Agent column, double-click to reset')
      : L('拖拽调整思考深度列宽度，双击恢复默认', 'Drag to resize Effort column, double-click to reset');
    return (
      <div className="relative w-px shrink-0 bg-zinc-200/70">
        <HoverTooltip
          content={L('拖拽调整列宽，双击恢复默认', 'Drag to resize column · Double-click to reset')}
          side="top"
          hoverOnly
        >
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={label}
            aria-valuemin={min}
            aria-valuemax={max}
            aria-valuenow={now}
            data-testid={isAgentCol ? 'cascade-resize-agent-col' : 'cascade-resize-reasoning-col'}
            data-resizing={active ? 'true' : undefined}
            onPointerDown={event => onResizeHandlePointerDown(handle, event)}
            onDoubleClick={() => onResizeHandleDoubleClick?.(handle)}
            onKeyDown={event => onResizeHandleKeyDown?.(handle, event)}
            className="group/col-resize absolute inset-y-0 -left-1 z-20 hidden w-[9px] cursor-col-resize touch-none select-none items-center justify-center focus-visible:outline-none sm:flex"
          >
            <span
              aria-hidden="true"
              className={`h-full w-[2px] transition-colors ${
                active
                  ? 'bg-accent/70'
                  : 'bg-transparent group-hover/col-resize:bg-accent/45 group-focus-visible/col-resize:bg-accent/60'
              }`}
            />
          </div>
        </HoverTooltip>
      </div>
    );
  };

  // === 桌面端：统一多级级联浮层（自动 1 / 2 / 3 列优雅适配，支持列宽与外框拉伸） ===
  return (
    <div
      data-testid="composer-model-cascade-popover"
      data-cascade-levels={String(levelCount)}
      data-has-reasoning={hasReasoningLevel ? 'true' : 'false'}
      className="flex min-h-0 min-w-0 flex-auto items-stretch"
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          onClose();
        }
      }}
    >
      {hasAgentLevel && renderAgentList(false)}
      {hasAgentLevel && renderColumnDivider('agent-col')}
      <div data-testid="composer-cascade-model-pane" className="flex min-h-0 min-w-0 flex-1 flex-col">
        {modelSearchBox}
        <ModelProbeWarningBanner
          warning={modelWarning}
          warningDetail={modelWarningDetail}
          usingCachedModels={models.length > 0}
          refreshing={refreshingModels}
          onRetry={onRefreshModels}
          mobileSheet={false}
        />
        {renderModelList(false)}
      </div>
      {hasReasoningLevel && renderColumnDivider('reasoning-col')}
      {hasReasoningLevel && renderReasoningList(false)}
    </div>
  );
}
