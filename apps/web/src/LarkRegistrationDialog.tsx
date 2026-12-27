import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useCountDown } from 'ahooks';
import { Input } from 'antd';
import { QRCodeSVG } from 'qrcode.react';
import { Check, CheckCircle2, ExternalLink, FolderOpen, RefreshCw, X } from 'lucide-react';
import { formatLarkListeningDisabledCopy } from '@agent-dock/agent-dock-shared';
import { AgentIcon } from './AgentIcon';
import { api, type Agent, type LarkConfig } from './api';
import { useBi, useLocale } from './i18n';
import type { RegistrationResult } from './lark-registration';
import { Spinner } from './Loaders';
import { useLarkRegistration } from './useLarkRegistration';
import { useModalFocusTrap } from './useModalFocusTrap';

export function LarkRegistrationDialog({
  agents,
  defaultWorkspace,
  onClose,
  onComplete
}: {
  agents?: Agent[];
  defaultWorkspace?: string;
  onClose(): void;
  onComplete(result: RegistrationResult, options?: { openAdvanced?: boolean; updatedConfig?: LarkConfig }): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const { state, start, cancel } = useLarkRegistration();
  const panel = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const autoStartedRef = useRef(false);

  const capabilities = useQuery({ queryKey: ['system-capabilities'], queryFn: api.systemCapabilities, staleTime: 60_000 });
  const fallbackAgentsQuery = useQuery({ queryKey: ['agents'], queryFn: () => api.agents(false), enabled: !agents });
  const usableAgents = useMemo(() => (agents ?? fallbackAgentsQuery.data ?? []).filter(a => !a.disabled), [agents, fallbackAgentsQuery.data]);

  const [selectedAgentId, setSelectedAgentId] = useState('');
  const [workspace, setWorkspace] = useState(defaultWorkspace ?? '');
  const [wizardDone, setWizardDone] = useState<LarkConfig | null>(null);

  useEffect(() => {
    if (!selectedAgentId && usableAgents.length > 0) {
      setSelectedAgentId(usableAgents[0]!.id);
    }
  }, [selectedAgentId, usableAgents]);

  useEffect(() => {
    if (!workspace && (defaultWorkspace || capabilities.data?.homeDirectory || capabilities.data?.workingDirectory)) {
      setWorkspace(defaultWorkspace || capabilities.data?.homeDirectory || capabilities.data?.workingDirectory || '');
    }
  }, [workspace, defaultWorkspace, capabilities.data?.homeDirectory, capabilities.data?.workingDirectory]);

  // 打开弹窗即自动生成二维码，消除多余的「再点一次生成」空白等待
  useEffect(() => {
    if (autoStartedRef.current) return;
    autoStartedRef.current = true;
    void start();
  }, [start]);

  const pickDirectory = useMutation({
    mutationFn: api.selectDirectory,
    onSuccess: res => setWorkspace(res.path)
  });

  const completeSetup = useMutation({
    mutationFn: async (result: RegistrationResult) => {
      return api.saveLarkConfig({
        stage: 'agent',
        originalAppId: result.appId,
        appId: result.appId,
        defaultAgentId: selectedAgentId || usableAgents[0]?.id,
        ...(workspace.trim() ? { workspace: workspace.trim() } : {}),
        listening: true
      });
    },
    onSuccess: updatedConfig => {
      setWizardDone(updatedConfig);
    }
  });

  const close = () => {
    cancel();
    if (wizardDone && state.kind === 'success') {
      onComplete(state.result, { openAdvanced: false, updatedConfig: wizardDone });
      return;
    }
    onClose();
  };
  useModalFocusTrap({ panel, initial: closeButton, dismissible: true, onDismiss: close });

  const [remaining] = useCountDown({ targetDate: state.kind === 'waiting' ? state.expiresAt : undefined });
  const expired = state.kind === 'waiting' && Date.now() >= state.expiresAt;
  const busy = state.kind === 'starting' || state.kind === 'saving';
  const currentStep = wizardDone ? 3 : state.kind === 'success' ? 2 : 1;

  const buttonClass = 'ui-press inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl px-3.5 text-[13px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-50 sm:min-h-9 sm:rounded-lg sm:px-3.5 sm:text-[12.5px]';

  const steps = [
    { num: 1, label: L('扫码创建', 'Scan QR') },
    { num: 2, label: L('选择 Agent', 'Pick Agent') },
    { num: 3, label: L('完成接入', 'Ready') }
  ] as const;

  return (
    <div className="ui-overlay fixed inset-0 z-[70] grid place-items-center bg-scrim/35 p-3 sm:p-4" onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby="lark-registration-title" data-testid="lark-registration-dialog" className="ui-dialog flex max-h-[calc(100dvh-2rem)] w-full max-w-[460px] flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-zinc-100 px-4 py-3 sm:px-5">
          <h2 id="lark-registration-title" className="text-[15.5px] font-semibold text-zinc-900">
            {L('接入飞书机器人', 'Connect Lark Bot')}
          </h2>
          <button ref={closeButton} type="button" aria-label={L('关闭扫码创建', 'Close QR registration')} onClick={close} className="grid h-8 w-8 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700">
            <X size={16}/>
          </button>
        </div>

        {/* 3-step indicator */}
        <div className="flex items-center justify-between border-b border-zinc-100 bg-zinc-50/60 px-5 py-2.5 text-[11.5px]">
          {steps.map((step, index) => {
            const active = currentStep === step.num;
            const done = currentStep > step.num;
            return (
              <div key={step.num} className="flex items-center gap-1.5">
                <span className={`grid h-5 w-5 shrink-0 place-items-center rounded-full text-[11px] font-semibold ${
                  done ? 'bg-emerald-500 text-white' : active ? 'bg-accent text-accent-fg' : 'bg-zinc-200/80 text-zinc-500'
                }`}>
                  {done ? <Check size={11} strokeWidth={2.5}/> : step.num}
                </span>
                <span className={active || done ? 'font-medium text-zinc-800' : 'text-zinc-400'}>{step.label}</span>
                {index < steps.length - 1 && <span className="mx-1 text-zinc-300" aria-hidden="true">/</span>}
              </div>
            );
          })}
        </div>

        <div className="space-y-4 overflow-y-auto px-5 py-5 text-[12.5px] leading-5 text-zinc-600" aria-live="polite">
          {currentStep === 1 && (
            <>
              {(busy || state.kind === 'idle') && (
                <div className="flex min-h-48 flex-col items-center justify-center gap-3 text-zinc-500">
                  <Spinner size={24} className="text-accent"/>
                  <span>{state.kind === 'saving' ? L('授权已完成，正在保存机器人…', 'Authorized — saving bot…') : L('正在生成飞书授权二维码…', 'Generating Lark authorization QR…')}</span>
                </div>
              )}

              {state.kind === 'waiting' && !expired && (
                <div className="flex flex-col items-center gap-3 text-center">
                  <div className="w-full max-w-[236px] rounded-xl border border-zinc-100 bg-white p-2.5 shadow-sm">
                    <QRCodeSVG value={state.url} size={216} marginSize={3} className="h-auto w-full" title={L('使用飞书扫描二维码创建机器人', 'Scan QR code with Lark to create bot')}/>
                  </div>
                  <p className="font-medium text-zinc-800">
                    {state.slow ? L('飞书暂时限流，正在继续等待授权…', 'Temporarily rate-limited by Lark; still waiting…') : L('打开飞书扫一扫，确认创建机器人', 'Scan with Lark to authorize your new bot')}
                  </p>
                  <p className="text-[11.5px] text-zinc-400">
                    {L('二维码将在', 'Expires in ')} {Math.max(1, Math.ceil(remaining / 1000))} {L('秒后过期', 's')}
                  </p>
                  <a href={state.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[12px] text-zinc-500 underline underline-offset-4 hover:text-zinc-800">
                    {L('在浏览器打开授权页', 'Open in Browser')}<ExternalLink size={12}/>
                  </a>
                </div>
              )}

              {(expired || state.kind === 'error') && (
                <div role="alert" className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-amber-800">
                  {expired ? L('二维码已过期，请点击下方重新生成。', 'QR code expired. Click Regenerate below.') : state.kind === 'error' ? state.message : ''}
                </div>
              )}
            </>
          )}

          {currentStep === 2 && state.kind === 'success' && (
            <div className="space-y-4">
              <div className="flex items-center gap-2.5 rounded-xl border border-emerald-200/80 bg-emerald-50/60 px-3.5 py-2.5">
                <CheckCircle2 size={16} className="shrink-0 text-emerald-600"/>
                <div className="min-w-0">
                  <p className="truncate font-medium text-emerald-900">{state.result.appName}</p>
                  <p className="text-[11.5px] text-emerald-700">{L('凭证已自动保存，选择默认 Agent 即可开始使用', 'Credentials saved — pick a default Agent to finish')}</p>
                </div>
              </div>

              <div>
                <div className="mb-2 text-[12px] font-medium text-zinc-700">{L('默认 Agent', 'Default Agent')}</div>
                <div className="flex flex-wrap gap-1.5">
                  {usableAgents.map(agent => (
                    <button
                      key={agent.id}
                      type="button"
                      aria-pressed={selectedAgentId === agent.id}
                      onClick={() => setSelectedAgentId(agent.id)}
                      className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[12px] font-medium transition-colors ${
                        selectedAgentId === agent.id
                          ? 'border-accent bg-accent text-accent-fg'
                          : 'border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50'
                      }`}
                    >
                      <AgentIcon agentId={agent.id} agentName={agent.name} size={13}/>
                      <span>{agent.name}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="mb-1.5 text-[12px] font-medium text-zinc-700">{L('默认工作区', 'Default Workspace')}</div>
                <div className="flex items-center gap-1.5">
                  <Input
                    size="large"
                    value={workspace}
                    onChange={e => setWorkspace(e.target.value)}
                    placeholder={defaultWorkspace || capabilities.data?.homeDirectory || '/Users/you/workspace'}
                    className="flex-1 font-mono text-[12px]"
                  />
                  {capabilities.data?.directoryPicker && (
                    <button
                      type="button"
                      disabled={pickDirectory.isPending}
                      onClick={() => pickDirectory.mutate()}
                      aria-label={L('选择目录', 'Browse')}
                      className="grid h-10 w-10 shrink-0 place-items-center rounded-lg border border-zinc-200 text-zinc-500 hover:bg-zinc-50 hover:text-zinc-900"
                    >
                      <FolderOpen size={15}/>
                    </button>
                  )}
                </div>
              </div>

              {state.result.warning && <p className="text-[12px] text-amber-700">{state.result.warning}</p>}
              {state.result.config.listeningDisabled && (
                <p className="text-[12px] text-amber-700">
                  {formatLarkListeningDisabledCopy(state.result.config.listeningDisabledSource, locale).registrationNotice}
                </p>
              )}
              {completeSetup.error && (
                <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700">
                  {completeSetup.error instanceof Error ? completeSetup.error.message : String(completeSetup.error)}
                </p>
              )}
            </div>
          )}

          {currentStep === 3 && state.kind === 'success' && wizardDone && (
            <div className="flex flex-col items-center py-4 text-center">
              <span className="grid h-12 w-12 place-items-center rounded-full bg-emerald-50 text-emerald-600 ring-1 ring-emerald-200">
                <CheckCircle2 size={24}/>
              </span>
              <h3 className="mt-3 text-[15px] font-semibold text-zinc-900">
                {L(`${state.result.appName} 已接入就绪`, `${state.result.appName} is ready`)}
              </h3>
              <p className="mt-1 max-w-xs text-[12.5px] text-zinc-500">
                {L('现在可以在飞书里直接私聊或在群里 @它 开始对话，权限白名单等高级项随时可在设置中微调。', 'Message it directly or @mention it in any Lark group. You can fine-tune allowlists and advanced options anytime in Settings.')}
              </p>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-zinc-100 bg-zinc-50/50 px-4 py-3 sm:px-5">
          {currentStep === 1 && (
            <>
              <button type="button" onClick={close} className={`${buttonClass} border border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50`}>
                {state.kind === 'error' ? L('返回手动配置', 'Manual Setup') : L('取消', 'Cancel')}
              </button>
              {(state.kind === 'error' || expired) && (
                <button type="button" onClick={() => void start()} className={`${buttonClass} bg-accent text-accent-fg hover:opacity-90`}>
                  <RefreshCw size={12}/>
                  <span>{L('重新生成二维码', 'Regenerate QR')}</span>
                </button>
              )}
            </>
          )}

          {currentStep === 2 && state.kind === 'success' && (
            <>
              <button
                type="button"
                onClick={() => onComplete(state.result, { openAdvanced: true })}
                className={`${buttonClass} border border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50`}
              >
                {L('完整配置', 'Full Settings')}
              </button>
              <button
                type="button"
                data-testid="lark-registration-finish-btn"
                disabled={completeSetup.isPending || !selectedAgentId}
                onClick={() => completeSetup.mutate(state.result)}
                className={`${buttonClass} bg-accent text-accent-fg hover:opacity-90`}
              >
                {completeSetup.isPending ? <Spinner size={13}/> : <Check size={13}/>}
                <span>{completeSetup.isPending ? L('保存中…', 'Saving…') : L('完成接入', 'Complete Setup')}</span>
              </button>
            </>
          )}

          {currentStep === 3 && state.kind === 'success' && wizardDone && (
            <>
              <button
                type="button"
                onClick={() => onComplete(state.result, { openAdvanced: true, updatedConfig: wizardDone })}
                className={`${buttonClass} border border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50`}
              >
                {L('查看高级设置', 'Advanced Settings')}
              </button>
              <button
                type="button"
                onClick={() => onComplete(state.result, { openAdvanced: false, updatedConfig: wizardDone })}
                className={`${buttonClass} bg-accent text-accent-fg hover:opacity-90`}
              >
                {L('完成', 'Done')}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
