import { Spinner } from './Loaders';
import { useEffect, useRef } from 'react';
import { useCountDown } from 'ahooks';
import { QRCodeSVG } from 'qrcode.react';
import { Check, ExternalLink, RefreshCw, X } from 'lucide-react';
import { useLarkRegistration } from './useLarkRegistration';
import { useModalFocusTrap } from './useModalFocusTrap';
import { formatLarkListeningDisabledCopy } from '@agent-dock/agent-dock-shared';
import type { RegistrationResult } from './lark-registration';
import { useBi, useLocale } from './i18n';

export function LarkRegistrationDialog({ onClose, onComplete }: { onClose(): void; onComplete(result: RegistrationResult): void }) {
  const L = useBi();
  const locale = useLocale();
  const { state, start, cancel } = useLarkRegistration();
  const panel = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const autoStartedRef = useRef(false);
  const close = () => { cancel(); onClose(); };
  useModalFocusTrap({ panel, initial: closeButton, dismissible: true, onDismiss: close });

  useEffect(() => {
    if (autoStartedRef.current) return;
    autoStartedRef.current = true;
    if (state.kind === 'idle') void start();
  }, [state.kind, start]);

  const [remaining] = useCountDown({ targetDate: state.kind === 'waiting' ? state.expiresAt : undefined });
  const expired = state.kind === 'waiting' && Date.now() >= state.expiresAt;
  const busy = state.kind === 'starting' || state.kind === 'saving';
  const stepIndex = state.kind === 'success' ? 2 : 1;
  const buttonClass = 'inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl px-3.5 text-body font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-50 sm:min-h-8 sm:rounded-lg sm:px-3';

  return <div className="ui-overlay fixed inset-0 z-[70] grid place-items-center bg-scrim/35 p-3 sm:p-4" onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
    <div ref={panel} role="dialog" aria-modal="true" aria-labelledby="lark-registration-title" data-testid="lark-registration-dialog" className="ui-dialog flex max-h-[calc(100dvh-2rem)] w-full max-w-[440px] flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-elevated shadow-3">
      <div className="flex items-center justify-between border-b border-zinc-100 px-5 py-3.5">
        <h2 id="lark-registration-title" className="text-title font-semibold text-zinc-900">{L("扫码创建飞书机器人", "Scan QR to Create Lark Bot")}</h2>
        <button ref={closeButton} type="button" aria-label={L("关闭扫码创建", "Close QR registration")} onClick={close} className="ui-press grid h-8 w-8 place-items-center rounded-lg text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"><X size={16}/></button>
      </div>

      {/* 3 段 2px 进度条 + 单行步骤名 */}
      <div className="px-5 pt-4">
        <div className="grid grid-cols-3 gap-1.5" aria-hidden="true">
          {[1, 2, 3].map(seg => (
            <span
              key={seg}
              className={`h-0.5 rounded-full transition-colors duration-200 ${seg <= stepIndex ? 'bg-accent' : 'bg-zinc-200'}`}
            />
          ))}
        </div>
        <p className="mt-2 text-caption text-zinc-500">
          <span className={stepIndex === 1 ? 'font-medium text-zinc-900' : ''}>{L("扫码创建", "Scan QR")}</span>
          <span className="mx-1.5 text-zinc-300">→</span>
          <span className={stepIndex === 2 ? 'font-medium text-zinc-900' : ''}>{L("选默认 Agent", "Pick Agent")}</span>
          <span className="mx-1.5 text-zinc-300">→</span>
          <span>{L("发条测试消息", "Test message")}</span>
        </p>
      </div>

      <div className="space-y-4 overflow-y-auto px-5 py-5 text-body text-zinc-600">
        <div aria-live="polite">
          {(busy || state.kind === 'idle') && (
            <div className="flex min-h-[240px] flex-col items-center justify-center gap-3">
              <Spinner size={24} className="text-zinc-500"/>
              <span className="text-caption text-zinc-500">
                {state.kind === 'saving' ? L("授权已完成，正在保存机器人…", "Authorized — saving bot…") : L("正在生成二维码…", "Generating QR code…")}
              </span>
            </div>
          )}
          {state.kind === 'waiting' && !expired && (
            <div className="flex flex-col items-center gap-3">
              <div className="rounded-xl border border-zinc-200 bg-white p-3">
                <QRCodeSVG value={state.url} size={216} marginSize={2} className="block" title={L("使用飞书扫描二维码创建机器人", "Scan QR code with Lark to create bot")}/>
              </div>
              <p className="text-center text-body text-zinc-700">
                {state.slow ? L("飞书暂时限流，正在继续等待授权…", "Temporarily rate-limited by Lark; still waiting…") : L("用飞书扫码并确认授权", "Scan with Lark and confirm")}
              </p>
              <div className="flex items-center gap-3 text-micro text-zinc-500">
                <span className="tabular-nums">{L(`${Math.max(1, Math.ceil(remaining / 1000))} 秒后过期`, `Expires in ${Math.max(1, Math.ceil(remaining / 1000))}s`)}</span>
                <span aria-hidden="true" className="text-zinc-300">·</span>
                <a href={state.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-zinc-700 underline underline-offset-4 hover:text-zinc-900">
                  {L("在浏览器打开", "Open in browser")}
                  <ExternalLink size={11}/>
                </a>
              </div>
            </div>
          )}
          {(expired || state.kind === 'error') && (
            <div role="alert" className="space-y-3 rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-caption text-amber-900">
              <p>{expired ? L("二维码已过期，请重试重新生成。", "QR code expired. Try again.") : state.kind === 'error' ? state.message : ''}</p>
            </div>
          )}
          {state.kind === 'success' && (
            <div className="space-y-3 py-2 text-center">
              <span className="ui-icon-pop mx-auto grid h-11 w-11 place-items-center rounded-full bg-emerald-50 text-success">
                <Check size={22} strokeWidth={2.2}/>
              </span>
              <p className="text-title font-semibold text-zinc-900">{L("机器人已创建", "Bot created")}</p>
              <div className="rounded-xl border border-zinc-200 bg-zinc-50 px-3.5 py-2.5 text-left">
                <p className="break-words text-body font-medium text-zinc-900">{state.result.appName}</p>
                <p className="mt-0.5 break-all font-mono text-caption text-zinc-500">{state.result.appId}</p>
              </div>
              {state.result.warning && <p className="text-caption text-warning">{state.result.warning}</p>}
              {state.result.config.listeningDisabled && <p className="text-caption text-warning">{formatLarkListeningDisabledCopy(state.result.config.listeningDisabledSource, locale).registrationNotice}</p>}
            </div>
          )}
        </div>
      </div>

      <div className="flex flex-wrap justify-end gap-2 border-t border-zinc-100 px-5 py-3">
        <button type="button" onClick={close} className={`${buttonClass} border border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50`}>
          {state.kind === 'error' ? L("返回手动配置", "Manual Setup") : state.kind === 'success' ? L("稍后配置", "Later") : L("取消", "Cancel")}
        </button>
        {state.kind === 'success' ? (
          <button type="button" onClick={() => onComplete(state.result)} className={`${buttonClass} bg-accent text-accent-fg hover:bg-accent/90`}>
            {L("选默认 Agent", "Pick Agent")}
          </button>
        ) : (state.kind === 'error' || expired) && (
          <button type="button" onClick={() => void start()} className={`${buttonClass} border border-zinc-200 bg-white text-zinc-800 hover:bg-zinc-50`}>
            <RefreshCw size={13}/>
            {L("重试", "Retry")}
          </button>
        )}
      </div>
    </div>
  </div>;
}
