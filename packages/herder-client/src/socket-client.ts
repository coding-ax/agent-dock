import { createConnection, type Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import type {
  HerdrAgentInfo,
  HerdrAgentStatus,
  HerdrErrorBody,
  HerdrEventEnvelope,
  HerdrPaneInfo,
  HerdrPaneReadResult,
  HerdrPongResult,
  HerdrReadFormat,
  HerdrReadSource,
  HerdrSessionSnapshot,
  HerdrSplitDirection,
  HerdrSubscriptionSpec,
  HerdrTabInfo,
  HerdrWorkspaceInfo
} from './protocol.js';

export class HerdrRpcError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly method?: string
  ) {
    super(message);
    this.name = 'HerdrRpcError';
  }
}

export interface HerdrSocketClientOptions {
  socketPath: string;
  /** Default RPC timeout in milliseconds; default 30_000. */
  defaultTimeoutMs?: number;
}

export interface HerdrSubscribeHandlers {
  onEvent(event: HerdrEventEnvelope): void;
  /** Called after `events_lost` or socket disconnect once reconnected and reconciled via `session.snapshot`. */
  onReconcile?(snapshot: HerdrSessionSnapshot, reason: 'events_lost' | 'reconnect'): void;
  onError?(error: Error): void;
  /** Initial reconnect delay in ms (exponentially backed off up to 5s). Default 250ms. */
  reconnectDelayMs?: number;
  /** Maximum consecutive reconnect attempts before giving up (default 20). */
  maxReconnectAttempts?: number;
}

export interface HerdrEventSubscription {
  close(): void;
  isConnected(): boolean;
}

function isErrorResponse(value: unknown): value is { id?: string; error: HerdrErrorBody } {
  return Boolean(
    value
    && typeof value === 'object'
    && 'error' in value
    && (value as { error?: unknown }).error
    && typeof (value as { error: unknown }).error === 'object'
  );
}

function isSuccessResponse(value: unknown): value is { id: string; result: Record<string, unknown> } {
  return Boolean(
    value
    && typeof value === 'object'
    && typeof (value as { id?: unknown }).id === 'string'
    && 'result' in value
    && (value as { result?: unknown }).result
    && typeof (value as { result: unknown }).result === 'object'
  );
}

function isEventEnvelope(value: unknown): value is HerdrEventEnvelope {
  return Boolean(
    value
    && typeof value === 'object'
    && typeof (value as { event?: unknown }).event === 'string'
    && 'data' in value
    && (value as { data?: unknown }).data
    && typeof (value as { data: unknown }).data === 'object'
  );
}

/**
 * Unix Domain Socket NDJSON client for `herdrdev/herdr` v0.9.5.
 * Each RPC opens a lightweight connection (matching Herdr's own `cli/client` model)
 * so concurrent calls never head-of-line block long-running `agent.wait` / `events.subscribe` streams.
 */
export class HerdrSocketClient {
  public readonly socketPath: string;
  private readonly defaultTimeoutMs: number;

  constructor(options: HerdrSocketClientOptions) {
    this.socketPath = options.socketPath;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
  }

  async request<TResult = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = this.defaultTimeoutMs
  ): Promise<TResult> {
    const id = `ad_${randomUUID().slice(0, 12)}`;
    const payload = `${JSON.stringify({ id, method, params })}\n`;

    return new Promise<TResult>((resolve, reject) => {
      let settled = false;
      let buffer = '';
      const socket = createConnection(this.socketPath);
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            finishError(new HerdrRpcError('timeout', `Herdr RPC "${method}" timed out after ${timeoutMs}ms`, method));
          }, timeoutMs)
        : undefined;
      timer?.unref?.();

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        socket.removeAllListeners();
        if (!socket.destroyed) socket.destroy();
      };

      const finishOk = (result: TResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const finishError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      socket.once('connect', () => {
        socket.write(payload);
      });

      socket.on('data', chunk => {
        buffer += chunk.toString('utf8');
        let newlineIndex: number;
        while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newlineIndex).trim();
          buffer = buffer.slice(newlineIndex + 1);
          if (!line) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          if (isErrorResponse(parsed)) {
            if (!parsed.id || parsed.id === id) {
              finishError(new HerdrRpcError(parsed.error.code || 'herdr_error', parsed.error.message || 'Herdr RPC failed', method));
              return;
            }
          } else if (isSuccessResponse(parsed) && parsed.id === id) {
            finishOk(parsed.result as TResult);
            return;
          }
        }
      });

      socket.once('error', error => {
        const err = error as NodeJS.ErrnoException;
        const code = err.code === 'ENOENT' || err.code === 'ECONNREFUSED' ? 'socket_unavailable' : (err.code || 'socket_error');
        finishError(new HerdrRpcError(code, `Failed to connect to Herdr socket (${this.socketPath}): ${err.message}`, method));
      });

      socket.once('close', () => {
        if (!settled) {
          finishError(new HerdrRpcError('socket_closed', `Herdr socket closed before answering "${method}"`, method));
        }
      });
    });
  }

  async ping(timeoutMs = 3_000): Promise<HerdrPongResult> {
    return this.request<HerdrPongResult>('ping', {}, timeoutMs);
  }

  async sessionSnapshot(): Promise<HerdrSessionSnapshot> {
    const res = await this.request<{ type: 'session_snapshot'; snapshot: HerdrSessionSnapshot }>('session.snapshot', {});
    return res.snapshot;
  }

  async workspaceCreate(params: {
    cwd?: string;
    label?: string;
    focus?: boolean;
    env?: Record<string, string>;
  }): Promise<{ workspace: HerdrWorkspaceInfo; tab: HerdrTabInfo; root_pane: HerdrPaneInfo }> {
    return this.request('workspace.create', {
      ...(params.cwd ? { cwd: params.cwd } : {}),
      ...(params.label ? { label: params.label } : {}),
      focus: params.focus ?? false,
      ...(params.env && Object.keys(params.env).length ? { env: params.env } : {})
    });
  }

  async workspaceList(): Promise<HerdrWorkspaceInfo[]> {
    const res = await this.request<{ type: 'workspace_list'; workspaces: HerdrWorkspaceInfo[] }>('workspace.list', {});
    return res.workspaces ?? [];
  }

  async workspaceClose(workspaceId: string): Promise<void> {
    await this.request('workspace.close', { workspace_id: workspaceId });
  }

  async paneSplit(params: {
    workspace_id?: string;
    target_pane_id?: string;
    direction?: HerdrSplitDirection;
    cwd?: string;
    focus?: boolean;
    env?: Record<string, string>;
  }): Promise<{ pane: HerdrPaneInfo }> {
    return this.request('pane.split', {
      direction: params.direction ?? 'right',
      focus: params.focus ?? false,
      ...(params.workspace_id ? { workspace_id: params.workspace_id } : {}),
      ...(params.target_pane_id ? { target_pane_id: params.target_pane_id } : {}),
      ...(params.cwd ? { cwd: params.cwd } : {}),
      ...(params.env && Object.keys(params.env).length ? { env: params.env } : {})
    });
  }

  async paneRead(params: {
    pane_id: string;
    source?: HerdrReadSource;
    lines?: number;
    format?: HerdrReadFormat;
    strip_ansi?: boolean;
  }): Promise<HerdrPaneReadResult> {
    const res = await this.request<{ type: 'pane_read'; read: HerdrPaneReadResult }>('pane.read', {
      pane_id: params.pane_id,
      source: params.source ?? 'recent_unwrapped',
      ...(params.lines !== undefined ? { lines: params.lines } : {}),
      format: params.format ?? 'text',
      strip_ansi: params.strip_ansi ?? true
    });
    return res.read;
  }

  async paneGet(paneId: string): Promise<HerdrPaneInfo> {
    const res = await this.request<{ type: 'pane_info'; pane: HerdrPaneInfo }>('pane.get', { pane_id: paneId });
    return res.pane;
  }

  async paneSendText(paneId: string, text: string): Promise<void> {
    await this.request('pane.send_text', { pane_id: paneId, text });
  }

  async paneSendKeys(paneId: string, keys: string[]): Promise<void> {
    await this.request('pane.send_keys', { pane_id: paneId, keys });
  }

  async paneSendInput(paneId: string, text: string, keys: string[] = ['enter']): Promise<void> {
    await this.request('pane.send_input', {
      pane_id: paneId,
      ...(text ? { text } : {}),
      ...(keys.length ? { keys } : {})
    });
  }

  async paneClose(paneId: string): Promise<void> {
    await this.request('pane.close', { pane_id: paneId });
  }

  async agentList(): Promise<HerdrAgentInfo[]> {
    const res = await this.request<{ type: 'agent_list'; agents: HerdrAgentInfo[] }>('agent.list', {});
    return res.agents ?? [];
  }

  async agentGet(target: string): Promise<HerdrAgentInfo> {
    const res = await this.request<{ type: 'agent_info'; agent: HerdrAgentInfo }>('agent.get', { target });
    return res.agent;
  }

  async agentStart(params: {
    name: string;
    kind: string;
    pane_id: string;
    args?: string[];
    timeout_ms?: number;
  }): Promise<{ agent: HerdrAgentInfo; argv: string[] }> {
    const timeoutMs = params.timeout_ms ?? 45_000;
    return this.request(
      'agent.start',
      {
        name: params.name,
        kind: params.kind,
        pane_id: params.pane_id,
        ...(params.args?.length ? { args: params.args } : {}),
        ...(params.timeout_ms !== undefined ? { timeout_ms: params.timeout_ms } : {})
      },
      timeoutMs + 10_000
    );
  }

  async agentPrompt(params: {
    target: string;
    text: string;
    wait?: { until?: HerdrAgentStatus[]; timeout_ms?: number };
  }): Promise<HerdrAgentInfo> {
    const rpcTimeout = params.wait?.timeout_ms ? params.wait.timeout_ms + 15_000 : this.defaultTimeoutMs;
    const res = await this.request<{ type: 'agent_prompted'; agent: HerdrAgentInfo }>(
      'agent.prompt',
      {
        target: params.target,
        text: params.text,
        ...(params.wait ? { wait: params.wait } : {})
      },
      rpcTimeout
    );
    return res.agent;
  }

  async agentRead(params: {
    target: string;
    source?: HerdrReadSource;
    lines?: number;
    format?: HerdrReadFormat;
    strip_ansi?: boolean;
  }): Promise<HerdrPaneReadResult> {
    const res = await this.request<{ type: 'pane_read'; read: HerdrPaneReadResult }>('agent.read', {
      target: params.target,
      source: params.source ?? 'recent_unwrapped',
      ...(params.lines !== undefined ? { lines: params.lines } : {}),
      format: params.format ?? 'text',
      strip_ansi: params.strip_ansi ?? true
    });
    return res.read;
  }

  async agentSendKeys(target: string, keys: string[]): Promise<void> {
    await this.request('agent.send_keys', { target, keys });
  }

  async agentWait(params: {
    target: string;
    until?: HerdrAgentStatus[];
    timeout_ms?: number;
  }): Promise<HerdrAgentInfo> {
    const rpcTimeout = params.timeout_ms ? params.timeout_ms + 10_000 : 120_000;
    const res = await this.request<{ type: 'agent_info'; agent: HerdrAgentInfo }>(
      'agent.wait',
      {
        target: params.target,
        ...(params.until?.length ? { until: params.until } : {}),
        ...(params.timeout_ms !== undefined ? { timeout_ms: params.timeout_ms } : {})
      },
      rpcTimeout
    );
    return res.agent;
  }

  /**
   * Opens a long-lived `events.subscribe` NDJSON stream with automatic handling of
   * `events_lost` and unexpected socket disconnects, reconciling state via `session.snapshot`
   * after every reconnection.
   */
  async subscribe(
    subscriptions: HerdrSubscriptionSpec[],
    handlers: HerdrSubscribeHandlers
  ): Promise<HerdrEventSubscription> {
    let closed = false;
    let connected = false;
    let currentSocket: Socket | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    const baseDelay = handlers.reconnectDelayMs ?? 250;
    const maxAttempts = handlers.maxReconnectAttempts ?? 20;

    const connectOnce = (isReconnect: boolean, reconcileReason?: 'events_lost' | 'reconnect'): Promise<void> =>
      new Promise<void>((resolveInitial, rejectInitial) => {
        if (closed) {
          resolveInitial();
          return;
        }
        let initialSettled = false;
        let buffer = '';
        let lostEvents = false;
        const reqId = `sub_${randomUUID().slice(0, 12)}`;
        const socket = createConnection(this.socketPath);
        currentSocket = socket;

        const scheduleReconnect = (reason: 'events_lost' | 'reconnect') => {
          connected = false;
          if (closed) return;
          if (attempts >= maxAttempts) {
            handlers.onError?.(new HerdrRpcError('reconnect_exhausted', `Herdr subscription reconnect exhausted after ${attempts} attempts`, 'events.subscribe'));
            return;
          }
          const delay = Math.min(baseDelay * 2 ** attempts, 5_000);
          attempts += 1;
          reconnectTimer = setTimeout(() => {
            reconnectTimer = undefined;
            if (closed) return;
            void connectOnce(true, reason).catch(err => {
              handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
              scheduleReconnect(reason);
            });
          }, delay);
          reconnectTimer.unref?.();
        };

        socket.once('connect', () => {
          const payload = `${JSON.stringify({ id: reqId, method: 'events.subscribe', params: { subscriptions } })}\n`;
          socket.write(payload);
        });

        socket.on('data', chunk => {
          buffer += chunk.toString('utf8');
          let idx: number;
          while ((idx = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, idx).trim();
            buffer = buffer.slice(idx + 1);
            if (!line) continue;
            let parsed: unknown;
            try {
              parsed = JSON.parse(line);
            } catch {
              continue;
            }
            if (isErrorResponse(parsed)) {
              const rpcErr = new HerdrRpcError(parsed.error.code || 'subscription_error', parsed.error.message || 'Herdr subscription error', 'events.subscribe');
              if (rpcErr.code === 'events_lost') {
                lostEvents = true;
                if (!socket.destroyed) socket.destroy();
                return;
              }
              if (!initialSettled) {
                initialSettled = true;
                socket.destroy();
                rejectInitial(rpcErr);
                return;
              }
              handlers.onError?.(rpcErr);
              continue;
            }
            if (isSuccessResponse(parsed) && parsed.id === reqId && parsed.result.type === 'subscription_started') {
              connected = true;
              attempts = 0;
              if (!initialSettled) {
                initialSettled = true;
                resolveInitial();
              }
              if (isReconnect && reconcileReason && handlers.onReconcile) {
                void this.sessionSnapshot()
                  .then(snapshot => {
                    if (!closed) handlers.onReconcile?.(snapshot, reconcileReason);
                  })
                  .catch(err => handlers.onError?.(err instanceof Error ? err : new Error(String(err))));
              }
              continue;
            }
            if (isEventEnvelope(parsed)) {
              handlers.onEvent(parsed);
            }
          }
        });

        socket.once('error', error => {
          const err = new HerdrRpcError('socket_error', `Herdr subscription socket error: ${error.message}`, 'events.subscribe');
          if (!initialSettled) {
            initialSettled = true;
            rejectInitial(err);
            return;
          }
          handlers.onError?.(err);
        });

        socket.once('close', () => {
          if (currentSocket === socket) currentSocket = undefined;
          connected = false;
          if (!initialSettled) {
            initialSettled = true;
            rejectInitial(new HerdrRpcError('socket_closed', 'Herdr subscription closed before starting', 'events.subscribe'));
            return;
          }
          if (!closed) {
            scheduleReconnect(lostEvents ? 'events_lost' : 'reconnect');
          }
        });
      });

    await connectOnce(false);

    return {
      close() {
        closed = true;
        connected = false;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = undefined;
        }
        if (currentSocket && !currentSocket.destroyed) {
          currentSocket.destroy();
        }
        currentSocket = undefined;
      },
      isConnected() {
        return connected && !closed;
      }
    };
  }
}
