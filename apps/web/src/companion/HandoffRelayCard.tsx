import { memo, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { QueryClientContext, useMutation, useQuery } from '@tanstack/react-query';
import {
  AlertCircle,
  Ban,
  Check,
  ChevronRight,
  Clock,
  HelpCircle,
  Loader2,
  PanelRightOpen,
  Play,
  RotateCcw,
  Send,
  StickyNote,
  X
} from 'lucide-react';
import { api, type Agent, type AssistantState, type AssistantTask, type Session } from '../api';
import { AgentIcon } from '../AgentIcon';
import { KittenMark } from '../BrandLogo';
import { Disclosure } from '../Disclosure';
import { ModelVendorLogo } from '../ModelVendorLogo';
import { useBi, useLocale } from '../i18n';
import { resolveModelVendor } from '../model-vendor';
import { useDockStore } from '../store';
import { taskDisplayTitle } from './companion-model';
import { useCompanionStore } from './companion-store';
import { useCompanionNav } from './useCompanion';
import {
  buildActorIdentity,
  formatDurationClock,
  handoffPayloadTag,
  handoffStateLabel,
  isHandoffCardLive,
  liveSessionActionCopy,
  markHandoffAnimationPlayed,
  matchDispatchTask,
  resolveDispatchCardState,
  resolveHandoffElapsedMs,
  sanitizeHumanSummary,
  shouldPlayHandoffLaunchAnimation,
  type HandoffActorIdentity,
  type HandoffAnimKind,
  type HandoffCardState,
  type ParsedDispatchCall
} from './handoff-model';
import './companion.css';
import './lifecycle.css';

export function HandoffActorAvatar({ actor, size = 16 }: { actor: HandoffActorIdentity; size?: number }) {
  if (actor.kind === 'kitten') {
    return <KittenMark size={size}/>;
  }
  const vendor = resolveModelVendor(actor.model, actor.modelLabel, actor.agentId);
  if (vendor !== 'default') {
    return (
      <ModelVendorLogo
        modelId={actor.model}
        modelName={actor.modelLabel}
        agentHint={actor.agentId}
        size={size}
      />
    );
  }
  return <AgentIcon agentId={actor.agentId} agentName={actor.name} size={size}/>;
}

/** 隔离 1 秒刷新计时器：只在单张活跃卡片叶子内运行，绝不触发外层时间线重渲染。 */
const HandoffElapsedClock = memo(function HandoffElapsedClock({
  task,
  startedAt,
  completedAt,
  state,
  fallbackText
}: {
  task?: AssistantTask;
  startedAt?: string;
  completedAt?: string;
  state: HandoffCardState;
  fallbackText?: string;
}) {
  const L = useBi();
  const ticking = state === 'running' || state === 'dispatching' || state === 'rework' || state === 'needs' || state === 'waiting';
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [ticking]);

  const ms = resolveHandoffElapsedMs({ task, startedAt, completedAt, state, now });
  const clock = formatDurationClock(ms);
  const label = clock
    ? (state === 'needs' || state === 'waiting' ? L(`已等 ${clock}`, `Wait ${clock}`) : clock)
    : (fallbackText ?? '');
  if (!label) return null;
  return <span className="ui-handoff-elapsed">{label}</span>;
});

function StatePillIcon({ state, checkPop }: { state: HandoffCardState; checkPop: boolean }) {
  if (state === 'running') {
    return <span className="ui-handoff-dot" data-live="true" aria-hidden="true"/>;
  }
  if (state === 'waiting') return <Clock size={12} aria-hidden="true"/>;
  if (state === 'dispatching') return <Send size={11} aria-hidden="true"/>;
  if (state === 'needs') return <HelpCircle size={12} aria-hidden="true"/>;
  if (state === 'review' || state === 'succeeded') {
    return (
      <span className={checkPop ? 'ui-handoff-check-pop inline-flex' : 'inline-flex'} aria-hidden="true">
        <Check size={12} strokeWidth={2.4}/>
      </span>
    );
  }
  if (state === 'failed') return <AlertCircle size={12} aria-hidden="true"/>;
  if (state === 'rework') return <RotateCcw size={11} aria-hidden="true"/>;
  return <Ban size={11} aria-hidden="true"/>;
}

export interface HandoffMilestone {
  label: string;
  tone?: 'neutral' | 'done' | 'active' | 'rework' | 'error';
}

export interface HandoffRelayCardProps {
  id: string;
  state: HandoffCardState;
  source: HandoffActorIdentity;
  target: HandoffActorIdentity;
  title: string;
  summary: string;
  round?: number;
  anim?: HandoffAnimKind | null;
  reverse?: boolean;
  compactDone?: boolean;
  milestones?: HandoffMilestone[];
  checks?: string[];
  rawDetail?: string;
  task?: AssistantTask;
  startedAt?: string;
  completedAt?: string;
  fallbackTime?: string;
  busy?: boolean;
  actionError?: string;
  onApprove?: () => void;
  onRework?: (note: string) => void;
  onStartPlan?: () => void;
  onCancel?: () => void;
  onOpenSidePane?: () => void;
  onOpenNoteDrawer?: () => void;
  onReplyInMain?: () => void;
}

/**
 * v5 精密光学交接卡片（主会话派出便签 + 灵动督办单条回执共用同一套视觉原语）：
 * - 1px @property --beam-angle 棱镜流光描边（结单后收敛静框）
 * - 发起方 / 目标 Agent 全息扫描环 + 正版 @lobehub/icons / Kitten 图标
 * - 3 节点光学电路轨 + 双层流光脉动 + 单次交接光束与双声呐涟漪
 * - 4 柱纯 GPU 均衡器遥测 + 诚实耗时计时（零假百分比）
 * - 验收通过翠绿光波扫卡并优雅收拢为极简完成态
 */
export const HandoffRelayCard = memo(function HandoffRelayCard({
  id: _id,
  state,
  source,
  target,
  title,
  summary,
  round = 1,
  anim = null,
  reverse = false,
  compactDone = false,
  milestones = [],
  checks = [],
  rawDetail,
  task,
  startedAt,
  completedAt,
  fallbackTime,
  busy = false,
  actionError,
  onApprove,
  onRework,
  onStartPlan,
  onCancel,
  onOpenSidePane,
  onOpenNoteDrawer,
  onReplyInMain
}: HandoffRelayCardProps) {
  const L = useBi();
  const locale = useLocale();
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const gradId = `hf-grad-${uid}`;
  const [open, setOpen] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  const [reworkOpen, setReworkOpen] = useState(false);
  const [reworkDraft, setReworkDraft] = useState('');
  const [confirmCancel, setConfirmCancel] = useState(false);

  useEffect(() => {
    if (!confirmCancel) return;
    const timer = window.setTimeout(() => setConfirmCancel(false), 3_000);
    return () => window.clearTimeout(timer);
  }, [confirmCancel]);

  useEffect(() => {
    if (state !== 'review') setReworkOpen(false);
  }, [state]);

  const trailStroke = anim === 'return-success'
    ? 'rgb(var(--success))'
    : anim === 'return-needs'
      ? 'rgb(var(--warning))'
      : anim === 'return-failed'
        ? 'rgb(var(--danger))'
        : anim === 'rework'
          ? 'rgb(var(--chart-5))'
          : `url(#${gradId})`;

  const payloadTag = handoffPayloadTag(anim, locale);
  const stateLabel = handoffStateLabel(state, locale);
  const isTelemetryLive = state === 'running' || state === 'dispatching' || state === 'rework';
  const isCompactCompleted = state === 'succeeded' && compactDone;
  const hasDrawerContent = checks.length > 0 || Boolean(rawDetail) || Boolean(onOpenSidePane) || Boolean(onOpenNoteDrawer);

  const reworkPresets = useMemo(() => [
    L('补齐边界回归单测', 'Add edge-case regression tests'),
    L('核验亮暗主题与窄屏展示', 'Verify light/dark & mobile layout'),
    L('补充实际验证证据', 'Attach verification evidence')
  ], [L]);

  const submitRework = () => {
    const trimmed = reworkDraft.trim();
    if (!trimmed || !onRework) return;
    onRework(trimmed);
    setReworkOpen(false);
    setReworkDraft('');
  };

  const relayBar = (
    <div className="ui-handoff-rail">
      <span className="ui-handoff-actor ui-handoff-actor-source">
        <span className="ui-handoff-holo-seat">
          <svg className="ui-handoff-orbit-svg" viewBox="0 0 32 32" aria-hidden="true">
            <circle className="ui-handoff-orbit-ring" cx="16" cy="16" r="13.5"/>
          </svg>
          <HandoffActorAvatar actor={source} size={16}/>
        </span>
        <span className="ui-handoff-actor-name">{source.name}</span>
        <span className="ui-handoff-sonar ui-handoff-sonar-1" aria-hidden="true"/>
        <span className="ui-handoff-sonar ui-handoff-sonar-2" aria-hidden="true"/>
      </span>

      <div className="ui-handoff-track" aria-hidden="true">
        <svg className="ui-handoff-trail-svg" viewBox="0 0 180 38" preserveAspectRatio="none">
          <defs>
            <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="var(--handoff-src)"/>
              <stop offset="100%" stopColor="var(--handoff-tgt)"/>
            </linearGradient>
          </defs>
          <path className="ui-handoff-trail-path" d="M 4 19 Q 90 -1 176 19" stroke={trailStroke}/>
        </svg>
        <div className="ui-handoff-rail-base">
          <div className="ui-handoff-wave"/>
          <div className="ui-handoff-photon"/>
        </div>
        <div className="ui-handoff-nodes">
          <span className="ui-handoff-node"/>
          <span className="ui-handoff-node"/>
          <span className="ui-handoff-node"/>
        </div>
        {state === 'failed'
          ? <span className="ui-handoff-rail-break"><X size={11} strokeWidth={2.5}/></span>
          : <span className="ui-handoff-rail-arrow" data-reverse={reverse ? 'true' : 'false'}/>}
        <div className="ui-handoff-payload" data-anim={anim ?? undefined}>
          {payloadTag && <span className="ui-handoff-payload-tag">{payloadTag}</span>}
          <span className="ui-handoff-payload-lines"><i/><i/></span>
        </div>
      </div>

      <span className="ui-handoff-actor ui-handoff-actor-target">
        <span className="ui-handoff-holo-seat">
          <svg className="ui-handoff-orbit-svg" viewBox="0 0 32 32" aria-hidden="true">
            <circle className="ui-handoff-orbit-ring" cx="16" cy="16" r="13.5"/>
          </svg>
          <HandoffActorAvatar actor={target} size={16}/>
        </span>
        <span className="ui-handoff-actor-name">{target.name}</span>
        {target.modelLabel && <span className="ui-handoff-actor-model" title={target.model ?? target.modelLabel}>{target.modelLabel}</span>}
        <span className="ui-handoff-sonar ui-handoff-sonar-1" aria-hidden="true"/>
        <span className="ui-handoff-sonar ui-handoff-sonar-2" aria-hidden="true"/>
      </span>

      <span className="ui-handoff-status-group">
        <span className="ui-handoff-pill" data-state={state}>
          <StatePillIcon state={state} checkPop={anim === 'approve-sweep'}/>
          <span>{stateLabel}</span>
        </span>
        <HandoffElapsedClock
          task={task}
          startedAt={startedAt}
          completedAt={completedAt}
          state={state}
          fallbackText={fallbackTime}
        />
      </span>
    </div>
  );

  return (
    <article
      id={`handoff-card-${uid}`}
      data-handoff-card=""
      data-state={state}
      data-src-tone={source.brandTone}
      data-tgt-tone={target.brandTone}
      data-anim={anim ?? undefined}
      data-compact-done={isCompactCompleted ? 'true' : undefined}
      className="ui-timeline-item ui-handoff-card"
    >
      {relayBar}

      {isCompactCompleted ? (
        <div className="ui-handoff-body">
          <div className="ui-handoff-compact-row">
            <div className="ui-handoff-compact-left">
              <span className={anim === 'approve-sweep' ? 'ui-handoff-check-pop inline-flex shrink-0 text-success' : 'inline-flex shrink-0 text-success'} aria-hidden="true">
                <Check size={13} strokeWidth={2.5}/>
              </span>
              <button
                type="button"
                onClick={() => hasDrawerContent && setOpen(v => !v)}
                aria-expanded={hasDrawerContent ? open : undefined}
                className="ui-handoff-title"
              >
                {title}
              </button>
            </div>
            <div className="ui-handoff-pills">
              {milestones.map((item, idx) => (
                <span key={idx} className="ui-handoff-ms-pill" data-tone={item.tone ?? 'done'}>
                  {item.tone === 'done' && <Check size={11} strokeWidth={2.4} aria-hidden="true"/>}
                  <span>{item.label}</span>
                </span>
              ))}
              {hasDrawerContent && (
                <button
                  type="button"
                  onClick={() => setOpen(v => !v)}
                  aria-expanded={open}
                  className="ui-handoff-expand-btn"
                >
                  <span>{open ? L('收起', 'Hide') : L('证据', 'Details')}</span>
                  <span className="ui-handoff-chev" data-open={open ? 'true' : 'false'}>
                    <ChevronRight size={13}/>
                  </span>
                </button>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="ui-handoff-body">
          <div className="ui-handoff-title-row">
            <div className="ui-handoff-title-left">
              <button
                type="button"
                onClick={() => hasDrawerContent && setOpen(v => !v)}
                aria-expanded={hasDrawerContent ? open : undefined}
                className="ui-handoff-title"
              >
                {title}
              </button>
              {round > 1 && (
                <span className="ui-handoff-round-badge">
                  {L(`第 ${round} 轮`, `Round ${round}`)}
                </span>
              )}
            </div>
            {hasDrawerContent && (
              <button
                type="button"
                onClick={() => setOpen(v => !v)}
                aria-expanded={open}
                className="ui-handoff-expand-btn"
              >
                <span>{open ? L('收起', 'Hide') : L('详情', 'Details')}</span>
                <span className="ui-handoff-chev" data-open={open ? 'true' : 'false'}>
                  <ChevronRight size={13}/>
                </span>
              </button>
            )}
          </div>

          <div className="ui-handoff-live-strip">
            <div className="ui-handoff-action-line">
              {isTelemetryLive ? (
                <span className="ui-handoff-eq" aria-hidden="true"><i/><i/><i/><i/></span>
              ) : state === 'review' || state === 'succeeded' ? (
                <span className="inline-flex shrink-0 text-success" aria-hidden="true"><Check size={13} strokeWidth={2.4}/></span>
              ) : state === 'needs' ? (
                <span className="inline-flex shrink-0 text-warning" aria-hidden="true"><HelpCircle size={13}/></span>
              ) : state === 'failed' ? (
                <span className="inline-flex shrink-0 text-danger" aria-hidden="true"><AlertCircle size={13}/></span>
              ) : state === 'waiting' ? (
                <span className="inline-flex shrink-0 text-zinc-500" aria-hidden="true"><Clock size={13}/></span>
              ) : (
                <span className="inline-flex shrink-0 text-zinc-400" aria-hidden="true"><Ban size={13}/></span>
              )}
              <span className="ui-handoff-action-text">
                <span key={summary} className="ui-handoff-ticker">{summary}</span>
              </span>
            </div>

            {milestones.length > 0 && (
              <div className="ui-handoff-pills">
                {milestones.map((item, idx) => (
                  <span key={idx} className="ui-handoff-ms-pill" data-tone={item.tone ?? 'neutral'}>
                    {item.tone === 'done' && <Check size={11} strokeWidth={2.4} aria-hidden="true"/>}
                    {item.tone === 'active' && <span className="ui-handoff-dot" data-live="true" aria-hidden="true"/>}
                    <span>{item.label}</span>
                  </span>
                ))}
              </div>
            )}
          </div>

          {reworkOpen && onRework ? (
            <div className="ui-handoff-composer" data-testid="handoff-rework-composer">
              <div className="ui-handoff-presets">
                {reworkPresets.map(preset => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setReworkDraft(preset)}
                    className="ui-handoff-preset"
                  >
                    {preset}
                  </button>
                ))}
              </div>
              <div className="ui-handoff-composer-row">
                <input
                  type="text"
                  value={reworkDraft}
                  onChange={event => setReworkDraft(event.target.value)}
                  onKeyDown={event => { if (event.key === 'Enter' && reworkDraft.trim()) submitRework(); }}
                  placeholder={L(`输入返工意见，直接交给 ${target.name}…`, `Enter rework note for ${target.name}…`)}
                  aria-label={L('返工意见', 'Rework feedback')}
                  className="ui-field ui-handoff-input"
                />
                <button
                  type="button"
                  disabled={busy || !reworkDraft.trim()}
                  onClick={submitRework}
                  data-variant="primary"
                  className="ui-handoff-btn"
                >
                  {busy ? <Loader2 size={12} className="animate-spin"/> : <Send size={12}/>}
                  <span>{L('发送返工', 'Send Rework')}</span>
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => { setReworkOpen(false); setReworkDraft(''); }}
                  className="ui-handoff-btn"
                >
                  {L('取消', 'Cancel')}
                </button>
              </div>
            </div>
          ) : (
            <div className="ui-handoff-actions">
              {state === 'review' && onApprove && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={onApprove}
                  data-variant="success"
                  data-testid="handoff-approve-btn"
                  className="ui-handoff-btn"
                >
                  {busy ? <Loader2 size={12} className="animate-spin"/> : <Check size={12} strokeWidth={2.5}/>}
                  <span>{L('验收通过', 'Approve')}</span>
                </button>
              )}
              {state === 'review' && onRework && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setReworkOpen(true)}
                  data-variant="rework"
                  data-testid="handoff-rework-btn"
                  className="ui-handoff-btn"
                >
                  <RotateCcw size={12}/>
                  <span>{L('打回返工', 'Rework')}</span>
                </button>
              )}
              {state === 'waiting' && onStartPlan && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={onStartPlan}
                  data-variant="primary"
                  className="ui-handoff-btn"
                >
                  {busy ? <Loader2 size={12} className="animate-spin"/> : <Play size={12}/>}
                  <span>{L('按计划开工', 'Start Plan')}</span>
                </button>
              )}
              {state === 'needs' && onReplyInMain && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={onReplyInMain}
                  data-variant="primary"
                  className="ui-handoff-btn"
                >
                  <Send size={12}/>
                  <span>{L('回复指示', 'Respond')}</span>
                </button>
              )}
              {onOpenSidePane && state !== 'waiting' && (
                <button
                  type="button"
                  onClick={onOpenSidePane}
                  className="ui-handoff-btn"
                >
                  <PanelRightOpen size={12}/>
                  <span>{L('侧边打开', 'Side Pane')}</span>
                </button>
              )}
              {onOpenNoteDrawer && (
                <button
                  type="button"
                  onClick={onOpenNoteDrawer}
                  className="ui-handoff-btn"
                >
                  <StickyNote size={12}/>
                  <span>{L('定位便签', 'Sticky Note')}</span>
                </button>
              )}
              {onCancel && (state === 'running' || state === 'rework' || state === 'waiting' || state === 'needs') && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (confirmCancel) {
                      setConfirmCancel(false);
                      onCancel();
                    } else {
                      setConfirmCancel(true);
                    }
                  }}
                  data-variant={confirmCancel ? 'danger' : undefined}
                  className="ui-handoff-btn"
                >
                  <Ban size={12}/>
                  <span>{confirmCancel ? L('再点确认取消', 'Click again to cancel') : L('取消', 'Cancel')}</span>
                </button>
              )}
            </div>
          )}

          {actionError && (
            <p role="alert" className="text-caption text-danger">{actionError}</p>
          )}
        </div>
      )}

      {hasDrawerContent && (
        <Disclosure open={open}>
          <div className="ui-handoff-drawer">
            {checks.length > 0 && (
              <div className="ui-handoff-checks">
                {checks.map((criterion, idx) => (
                  <div key={idx} className="ui-handoff-check-row">
                    <span className="ui-handoff-check-icon" aria-hidden="true">
                      <Check size={12} strokeWidth={2.4}/>
                    </span>
                    <span>{criterion}</span>
                  </div>
                ))}
              </div>
            )}
            {rawDetail && (
              <div>
                <button
                  type="button"
                  onClick={() => setRawOpen(v => !v)}
                  aria-expanded={rawOpen}
                  className="ui-handoff-link-btn"
                >
                  <span>{rawOpen ? L('收起记录详情', 'Hide raw details') : L('展开记录详情', 'Show raw details')}</span>
                  <span className="ui-handoff-chev" data-open={rawOpen ? 'true' : 'false'}>
                    <ChevronRight size={12}/>
                  </span>
                </button>
                <Disclosure open={rawOpen}>
                  <pre className="ui-handoff-raw-pre mt-1.5 font-sans">{rawDetail}</pre>
                </Disclosure>
              </div>
            )}
            <div className="ui-handoff-drawer-foot">
              <span>{`${source.name} → ${target.name}${target.modelLabel ? ` · ${target.modelLabel}` : ''}`}</span>
              <span className="inline-flex items-center gap-1.5">
                {onOpenNoteDrawer && (
                  <button type="button" onClick={onOpenNoteDrawer} className="ui-handoff-link-btn">
                    <StickyNote size={12}/>
                    <span>{L('在便签墙查看', 'Open in Notes')}</span>
                  </button>
                )}
                {onOpenSidePane && (
                  <button type="button" onClick={onOpenSidePane} className="ui-handoff-link-btn">
                    <PanelRightOpen size={12}/>
                    <span>{L('侧边分屏打开', 'Open in Side Pane')}</span>
                  </button>
                )}
              </span>
            </div>
          </div>
        </Disclosure>
      )}
    </article>
  );
});

/**
 * 实时连线的派活交接卡：仅在 QueryClient 存在时订阅任务/会话缓存，
 * 离线或单测无 Provider 渲染时优雅降级为纯事件展示，绝不崩溃。
 */
export const HandoffDispatchCard = memo(function HandoffDispatchCard({
  dispatch,
  turnOngoing,
  replay,
  sessionId,
  sessionAgentId,
  sessionModel,
  assistantLabel
}: {
  dispatch: ParsedDispatchCall;
  turnOngoing: boolean;
  replay: boolean;
  sessionId?: string;
  sessionAgentId?: string;
  sessionModel?: string;
  assistantLabel?: string;
}) {
  const qc = useContext(QueryClientContext);
  if (!qc) {
    return (
      <HandoffDispatchCardStatic
        dispatch={dispatch}
        turnOngoing={turnOngoing}
        replay={replay}
        sessionAgentId={sessionAgentId}
        sessionModel={sessionModel}
        assistantLabel={assistantLabel}
      />
    );
  }
  return (
    <HandoffDispatchCardLive
      dispatch={dispatch}
      turnOngoing={turnOngoing}
      replay={replay}
      sessionId={sessionId}
      sessionAgentId={sessionAgentId}
      sessionModel={sessionModel}
      assistantLabel={assistantLabel}
    />
  );
});

function HandoffDispatchCardStatic({
  dispatch,
  turnOngoing,
  replay,
  sessionAgentId,
  sessionModel,
  assistantLabel
}: {
  dispatch: ParsedDispatchCall;
  turnOngoing: boolean;
  replay: boolean;
  sessionAgentId?: string;
  sessionModel?: string;
  assistantLabel?: string;
}) {
  const L = useBi();
  const locale = useLocale();
  const state = resolveDispatchCardState({ dispatch, turnOngoing });
  const source = buildActorIdentity({
    isKitten: false,
    agentId: sessionAgentId,
    agentName: assistantLabel,
    model: sessionModel,
    locale
  });
  const target = buildActorIdentity({
    isKitten: false,
    agentId: dispatch.targetAgentId ?? sessionAgentId,
    model: dispatch.targetModel,
    locale
  });
  const title = dispatch.title || L('派出的侧边任务', 'Dispatched Side Task');
  const summary = liveSessionActionCopy({
    state,
    targetName: target.name,
    reworkNote: dispatch.reworkNote,
    summary: dispatch.notes,
    locale
  });
  const milestones: HandoffMilestone[] = dispatch.doneWhen.length > 0
    ? [{ label: L(`${dispatch.doneWhen.length} 项验收标准`, `${dispatch.doneWhen.length} criteria`), tone: state === 'succeeded' ? 'done' : 'neutral' }]
    : [];
  const anim: HandoffAnimKind | null = !replay && state === 'dispatching'
    ? (dispatch.action === 'rework' ? 'rework' : 'forward')
    : null;
  return (
    <HandoffRelayCard
      id={dispatch.eventId}
      state={state}
      source={source}
      target={target}
      title={title}
      summary={summary}
      anim={anim}
      reverse={state === 'review' || state === 'needs' || state === 'succeeded'}
      compactDone={state === 'succeeded'}
      milestones={milestones}
      checks={dispatch.doneWhen}
      rawDetail={dispatch.outputText}
      startedAt={dispatch.startedAt}
      completedAt={dispatch.completedAt}
    />
  );
}

function HandoffDispatchCardLive({
  dispatch,
  turnOngoing,
  replay,
  sessionId,
  sessionAgentId,
  sessionModel,
  assistantLabel
}: {
  dispatch: ParsedDispatchCall;
  turnOngoing: boolean;
  replay: boolean;
  sessionId?: string;
  sessionAgentId?: string;
  sessionModel?: string;
  assistantLabel?: string;
}) {
  const L = useBi();
  const locale = useLocale();
  const qc = useContext(QueryClientContext)!;
  const nav = useCompanionNav();

  const assistantData = useQuery<AssistantState>({
    queryKey: ['assistant-state'],
    queryFn: api.assistantState,
    enabled: false
  }).data;
  const sessionsData = useQuery<Session[]>({
    queryKey: ['sessions'],
    queryFn: api.sessions,
    enabled: false
  }).data;
  const agentsData = useQuery<Agent[]>({
    queryKey: ['agents'],
    queryFn: () => api.agents(),
    enabled: false
  }).data;

  const allTasks = assistantData?.tasks ?? [];
  const task = useMemo(
    () => matchDispatchTask(dispatch, allTasks, sessionId),
    [dispatch, allTasks, sessionId]
  );

  const hostSession = useMemo(
    () => (sessionId ? sessionsData?.find(s => s.id === sessionId) : undefined),
    [sessionsData, sessionId]
  );
  const targetSessionId = task?.sessionId ?? dispatch.targetSessionId;
  const targetSession = useMemo(
    () => (targetSessionId ? sessionsData?.find(s => s.id === targetSessionId) : undefined),
    [sessionsData, targetSessionId]
  );

  const mainId = assistantData?.mainSessionId ?? undefined;
  const ancestorIds = assistantData?.lifecycle?.ancestorSessionIds;
  const isMainCompanion = Boolean(
    mainId && (!sessionId || sessionId === mainId || ancestorIds?.includes(sessionId))
  );
  const kittenName = assistantData?.companion?.name?.trim()
    || assistantData?.mainSession?.customTitle?.trim()
    || undefined;

  const source = useMemo(() => buildActorIdentity({
    isKitten: isMainCompanion,
    kittenName,
    agentId: hostSession?.agentId ?? sessionAgentId,
    agentName: assistantLabel,
    model: hostSession?.model ?? sessionModel,
    agents: agentsData,
    locale
  }), [isMainCompanion, kittenName, hostSession?.agentId, hostSession?.model, sessionAgentId, assistantLabel, sessionModel, agentsData, locale]);

  const target = useMemo(() => buildActorIdentity({
    isKitten: false,
    agentId: task?.agentId ?? targetSession?.agentId ?? dispatch.targetAgentId ?? hostSession?.agentId ?? sessionAgentId,
    model: task?.model ?? targetSession?.model ?? dispatch.targetModel,
    agents: agentsData,
    locale
  }), [task?.agentId, task?.model, targetSession?.agentId, targetSession?.model, dispatch.targetAgentId, dispatch.targetModel, hostSession?.agentId, sessionAgentId, agentsData, locale]);

  const [anim, setAnim] = useState<HandoffAnimKind | null>(null);
  const [justLaunched, setJustLaunched] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const animTimerRef = useRef<number | undefined>(undefined);

  const playTransientAnim = (kind: HandoffAnimKind, durationMs = 1150) => {
    window.clearTimeout(animTimerRef.current);
    setAnim(kind);
    animTimerRef.current = window.setTimeout(() => setAnim(null), durationMs);
  };

  useEffect(() => () => window.clearTimeout(animTimerRef.current), []);

  const state = resolveDispatchCardState({
    dispatch,
    task,
    targetSession,
    turnOngoing,
    justLaunched
  });

  // 实时新派发只播一次发射光束与声呐签收；历史回放（replay=true）绝不重播。
  useEffect(() => {
    const launchKey = `launch:${dispatch.eventId}`;
    if (!shouldPlayHandoffLaunchAnimation({
      key: launchKey,
      replay,
      state,
      terminalTool: dispatch.terminal
    })) {
      return;
    }
    markHandoffAnimationPlayed(launchKey);
    setJustLaunched(true);
    playTransientAnim(dispatch.action === 'rework' ? 'rework' : 'forward', 1100);
    const launchDoneTimer = window.setTimeout(() => setJustLaunched(false), 1100);
    return () => window.clearTimeout(launchDoneTimer);
    // 仅针对该次派发事件触发一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dispatch.eventId, replay]);

  // 实时状态翻转（执行中 → 待验收 / 待拍板 / 失败 / 已验收）触发对应一次性光学回传。
  const prevStateRef = useRef<HandoffCardState>(state);
  useEffect(() => {
    const prev = prevStateRef.current;
    prevStateRef.current = state;
    if (prev === state) return;
    if (state === 'review' && (prev === 'running' || prev === 'rework' || prev === 'dispatching')) {
      playTransientAnim('return-success', 1050);
    } else if (state === 'needs' && (prev === 'running' || prev === 'rework' || prev === 'dispatching')) {
      playTransientAnim('return-needs', 1050);
    } else if (state === 'failed' && prev !== 'failed') {
      playTransientAnim('return-failed', 820);
    } else if (state === 'succeeded' && prev !== 'succeeded') {
      playTransientAnim('approve-sweep', 860);
    }
  }, [state]);

  const invalidateTasks = () => {
    void qc.invalidateQueries({ queryKey: ['assistant-state'] });
    void qc.invalidateQueries({ queryKey: ['sessions'] });
    void qc.invalidateQueries({ queryKey: ['boards'] });
    void qc.invalidateQueries({ queryKey: ['board'] });
  };

  const approveMutation = useMutation({
    mutationFn: () => api.assistantReviewTask(task!.id, { verdict: 'accepted' }, task?.nodeId),
    onMutate: () => setActionError(undefined),
    onSuccess: () => {
      playTransientAnim('approve-sweep', 860);
      invalidateTasks();
    },
    onError: err => setActionError(err instanceof Error ? err.message : L('验收失败', 'Approve failed'))
  });

  const reworkMutation = useMutation({
    mutationFn: (note: string) => api.assistantReviewTask(task!.id, { verdict: 'rework', note }, task?.nodeId),
    onMutate: () => setActionError(undefined),
    onSuccess: () => {
      playTransientAnim('rework', 1100);
      invalidateTasks();
    },
    onError: err => setActionError(err instanceof Error ? err.message : L('打回返工失败', 'Rework failed'))
  });

  const startPlanMutation = useMutation({
    mutationFn: () => api.assistantStartPlanned(task!.id, undefined, task?.nodeId),
    onMutate: () => setActionError(undefined),
    onSuccess: () => {
      playTransientAnim('forward', 1100);
      invalidateTasks();
    },
    onError: err => setActionError(err instanceof Error ? err.message : L('启动计划失败', 'Failed to start plan'))
  });

  const cancelMutation = useMutation({
    mutationFn: () => api.assistantCancelTask(task!.id, L('用户在交接卡上取消', 'Cancelled from handoff card')),
    onMutate: () => setActionError(undefined),
    onSuccess: invalidateTasks,
    onError: err => setActionError(err instanceof Error ? err.message : L('取消失败', 'Cancel failed'))
  });

  const busy = approveMutation.isPending || reworkMutation.isPending || startPlanMutation.isPending || cancelMutation.isPending;
  const title = task ? taskDisplayTitle(task) : (dispatch.title || L('派出的侧边任务', 'Dispatched Side Task'));
  const checks = task?.doneWhen?.length ? task.doneWhen : dispatch.doneWhen;
  const round = Math.max(1, (task?.round ?? 0) + 1);
  const summary = liveSessionActionCopy({
    state,
    targetName: target.name,
    targetSessionState: targetSession?.state,
    task,
    reworkNote: dispatch.reworkNote,
    summary: task?.notes || dispatch.notes,
    locale
  });

  const milestones: HandoffMilestone[] = [];
  if (checks.length > 0) {
    milestones.push({
      label: state === 'succeeded'
        ? L(`${checks.length}/${checks.length} 项达标`, `${checks.length}/${checks.length} met`)
        : L(`${checks.length} 项验收标准`, `${checks.length} criteria`),
      tone: state === 'succeeded' ? 'done' : state === 'failed' ? 'error' : 'neutral'
    });
  }
  if (targetSession?.state === 'running_tool' && isHandoffCardLive(state)) {
    milestones.push({ label: L('调用工具中', 'Running tool'), tone: 'active' });
  } else if (targetSession?.state === 'thinking' && isHandoffCardLive(state)) {
    milestones.push({ label: L('思考中', 'Thinking'), tone: 'active' });
  }
  if (state === 'rework' && round > 1) {
    milestones.push({ label: L(`第 ${round} 轮返工`, `Round ${round}`), tone: 'rework' });
  }

  const openNoteDrawer = task
    ? () => useCompanionStore.getState().openDrawer({
        highlight: task.id,
        ...(isMainCompanion || !sessionId ? {} : { scope: { kind: 'session', sessionId } })
      })
    : undefined;

  const openSidePane = task?.sessionId
    ? () => nav.openTask(task, 'pane')
    : (targetSessionId ? () => nav.openSession(targetSessionId) : undefined);

  const replyInMain = task
    ? () => {
        const draft = L(`关于「${title}」：`, `Regarding "${title}": `);
        if (!isMainCompanion && sessionId) {
          useDockStore.getState().setSessionDraft(sessionId, draft);
          nav.openSession(sessionId);
        } else {
          useCompanionStore.getState().draftForMain(draft);
          nav.openMain();
        }
      }
    : undefined;

  return (
    <HandoffRelayCard
      id={task?.id ?? dispatch.eventId}
      state={state}
      source={source}
      target={target}
      title={title}
      summary={summary}
      round={round}
      anim={anim}
      reverse={state === 'review' || state === 'needs' || state === 'succeeded'}
      compactDone={state === 'succeeded'}
      milestones={milestones}
      checks={checks}
      rawDetail={sanitizeHumanSummary(dispatch.outputText) || undefined}
      task={task}
      startedAt={dispatch.startedAt}
      completedAt={dispatch.completedAt}
      busy={busy}
      actionError={actionError}
      onApprove={task && state === 'review' ? () => approveMutation.mutate() : undefined}
      onRework={task && state === 'review' ? note => reworkMutation.mutate(note) : undefined}
      onStartPlan={task && state === 'waiting' && task.plan ? () => startPlanMutation.mutate() : undefined}
      onCancel={task && state !== 'succeeded' && state !== 'cancelled' ? () => cancelMutation.mutate() : undefined}
      onOpenSidePane={openSidePane}
      onOpenNoteDrawer={openNoteDrawer}
      onReplyInMain={state === 'needs' ? replyInMain : undefined}
    />
  );
}
