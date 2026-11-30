import { createServer, type Server, type Socket } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HerdrAgentInfo, HerdrAgentStatus, HerdrPaneInfo, HerdrWorkspaceInfo } from './protocol.js';

export interface MockHerdrPaneState {
  workspace: HerdrWorkspaceInfo;
  pane: HerdrPaneInfo;
  agent?: HerdrAgentInfo;
  env: Record<string, string>;
  args: string[];
  buffer: string;
  revision: number;
  completionSeq: number;
  receivedPrompts: string[];
  receivedKeys: string[][];
  receivedInputs: Array<{ text: string; keys: string[] }>;
}

export interface MockHerdrServerOptions {
  /** Custom handler triggered whenever `agent.prompt` arrives for a pane. */
  onPrompt?(pane: MockHerdrPaneState, text: string, helpers: MockHerdrHelpers): void | Promise<void>;
  /** Custom handler triggered whenever `pane.send_input` or `pane.send_text` arrives for a shell pane. */
  onPaneInput?(pane: MockHerdrPaneState, input: { text: string; keys: string[] }, helpers: MockHerdrHelpers): void | Promise<void>;
  /** Custom handler triggered whenever `agent.send_keys` or `pane.send_keys` arrives. */
  onSendKeys?(pane: MockHerdrPaneState, keys: string[], helpers: MockHerdrHelpers): void | Promise<void>;
  /** Optional nativeSessionId assigned when an agent starts. */
  initialNativeSessionId?: string;
  /** Optional number of initial `agent.start` calls that fail with `agent_pane_busy` (simulates shell boot). */
  busyStartAttempts?: number;
  /** Optional delay in ms during which `agent.start` reports `launch_pending: true` before becoming `interactive_ready`. */
  launchPendingMs?: number;
  /** Optional flag causing `agent.start` to boot into `blocked` state (simulates Codex update or Agy folder-trust prompt). */
  startBlocked?: boolean;
  /** Optional initial terminal buffer for newly created panes (simulates a CLI already showing a startup dialog). */
  initialPaneBuffer?: string;
  /** Optional set of rejected `agent.start` kinds to simulate Herdr's 24-kind enum check. */
  rejectAgentKinds?: ReadonlySet<string>;
}

export interface MockHerdrHelpers {
  setStatus(paneId: string, status: HerdrAgentStatus, extra?: { stateLabels?: Record<string, string>; nativeSessionId?: string }): void;
  appendOutput(paneId: string, text: string): void;
  emitPaneExited(paneId: string): void;
  emitEventsLost(): void;
  dropSubscribers(): void;
}

/**
 * Real local Unix Domain Socket NDJSON mock server implementing `herdrdev/herdr` v0.9.5 wire protocol
 * (`ping`, `session.snapshot`, `workspace.create/list/close`, `pane.read/send_text/send_keys/close`,
 * `agent.list/get/start/prompt/read/send_keys`, `events.subscribe` + `events_lost` + disconnect).
 */
export class MockHerdrServer {
  public readonly dir: string;
  public readonly socketPath: string;
  private readonly server: Server;
  private readonly panes = new Map<string, MockHerdrPaneState>();
  private readonly workspaces = new Map<string, HerdrWorkspaceInfo>();
  private readonly subscribers = new Set<{ socket: Socket; paneIds: Set<string> }>();
  private seq = 0;
  private remainingBusyStarts: number;

  constructor(private readonly options: MockHerdrServerOptions = {}) {
    this.dir = mkdtempSync(join(tmpdir(), 'herdr-mock-'));
    this.socketPath = join(this.dir, 'herdr.sock');
    this.remainingBusyStarts = options.busyStartAttempts ?? 0;
    this.server = createServer(socket => this.handleConnection(socket));
  }

  getPane(paneId: string): MockHerdrPaneState | undefined {
    return this.panes.get(paneId);
  }

  listPanes(): MockHerdrPaneState[] {
    return [...this.panes.values()];
  }

  readonly helpers: MockHerdrHelpers = {
    setStatus: (paneId, status, extra) => {
      const state = this.panes.get(paneId);
      if (!state || !state.agent) return;
      state.agent.agent_status = status;
      state.pane.agent_status = status;
      state.workspace.agent_status = status;
      if (extra?.stateLabels) state.agent.state_labels = extra.stateLabels;
      if (extra?.nativeSessionId) {
        state.agent.agent_session = {
          source: 'hook',
          agent: state.agent.agent ?? 'unknown',
          kind: 'session_id',
          value: extra.nativeSessionId
        };
      }
      if (status === 'done' || status === 'idle') {
        state.completionSeq += 1;
        state.agent.completion_seq = state.completionSeq;
      }
      this.broadcastEvent('pane.agent_status_changed', {
        pane_id: paneId,
        workspace_id: state.workspace.workspace_id,
        agent_status: status,
        agent: state.agent.agent,
        state_labels: state.agent.state_labels ?? {}
      }, paneId);
    },
    appendOutput: (paneId, text) => {
      const state = this.panes.get(paneId);
      if (!state) return;
      state.buffer = state.buffer ? `${state.buffer}\n${text}` : text;
      state.revision += 1;
      if (state.agent) state.agent.revision = state.revision;
    },
    emitPaneExited: paneId => {
      const state = this.panes.get(paneId);
      if (!state) return;
      this.broadcastEvent('pane_exited', {
        type: 'pane_exited',
        pane_id: paneId,
        workspace_id: state.workspace.workspace_id
      }, paneId);
    },
    emitEventsLost: () => {
      for (const sub of [...this.subscribers]) {
        if (!sub.socket.destroyed) {
          sub.socket.write(`${JSON.stringify({ id: '', error: { code: 'events_lost', message: 'Subscriber fell behind event history' } })}\n`);
          sub.socket.end();
        }
      }
    },
    dropSubscribers: () => {
      for (const sub of [...this.subscribers]) {
        sub.socket.destroy();
      }
    }
  };

  private broadcastEvent(event: string, data: Record<string, unknown>, paneId?: string) {
    const line = `${JSON.stringify({ event, data })}\n`;
    for (const sub of this.subscribers) {
      if (sub.socket.destroyed || !sub.socket.writable) continue;
      if (paneId && sub.paneIds.size > 0 && !sub.paneIds.has(paneId)) continue;
      try { sub.socket.write(line); } catch { /* ignore closed client socket during teardown */ }
    }
  }

  private findTarget(target: string): MockHerdrPaneState | undefined {
    const byPane = this.panes.get(target);
    if (byPane) return byPane;
    for (const state of this.panes.values()) {
      if (state.agent?.name === target || state.agent?.terminal_id === target) return state;
    }
    return undefined;
  }

  private handleConnection(socket: Socket) {
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let req: { id: string; method: string; params?: Record<string, unknown> };
        try {
          req = JSON.parse(line);
        } catch {
          continue;
        }
        this.dispatch(socket, req);
      }
    });
  }

  private sendOk(socket: Socket, id: string, result: Record<string, unknown>) {
    if (!socket.destroyed) socket.write(`${JSON.stringify({ id, result })}\n`);
  }

  private sendErr(socket: Socket, id: string, code: string, message: string) {
    if (!socket.destroyed) socket.write(`${JSON.stringify({ id, error: { code, message } })}\n`);
  }

  private dispatch(socket: Socket, req: { id: string; method: string; params?: Record<string, unknown> }) {
    const params = req.params ?? {};
    switch (req.method) {
      case 'ping':
        return this.sendOk(socket, req.id, { type: 'pong', version: '0.9.5', protocol: 1 });
      case 'session.snapshot':
        return this.sendOk(socket, req.id, {
          type: 'session_snapshot',
          snapshot: {
            workspaces: [...this.workspaces.values()],
            panes: [...this.panes.values()].map(s => s.pane),
            agents: [...this.panes.values()].map(s => s.agent).filter(Boolean)
          }
        });
      case 'workspace.list':
        return this.sendOk(socket, req.id, { type: 'workspace_list', workspaces: [...this.workspaces.values()] });
      case 'workspace.create': {
        this.seq += 1;
        const workspaceId = `ws_${this.seq}`;
        const tabId = `tab_${this.seq}`;
        const paneId = `pane_${this.seq}`;
        const cwd = typeof params.cwd === 'string' ? params.cwd : process.cwd();
        const label = typeof params.label === 'string' ? params.label : workspaceId;
        const env = (params.env && typeof params.env === 'object' ? params.env : {}) as Record<string, string>;
        const workspace: HerdrWorkspaceInfo = {
          workspace_id: workspaceId,
          number: this.seq,
          label,
          focused: Boolean(params.focus),
          pane_count: 1,
          tab_count: 1,
          active_tab_id: tabId,
          agent_status: 'idle'
        };
        const tab = { tab_id: tabId, workspace_id: workspaceId, label: 'main', focused: true };
        const pane: HerdrPaneInfo = {
          pane_id: paneId,
          workspace_id: workspaceId,
          tab_id: tabId,
          cwd,
          agent_status: 'idle',
          revision: 1
        };
        this.workspaces.set(workspaceId, workspace);
        this.panes.set(paneId, {
          workspace,
          pane,
          env,
          args: [],
          buffer: this.options.initialPaneBuffer ?? '',
          revision: 1,
          completionSeq: 0,
          receivedPrompts: [],
          receivedKeys: [],
          receivedInputs: []
        });
        return this.sendOk(socket, req.id, { type: 'workspace_created', workspace, tab, root_pane: pane });
      }
      case 'pane.get': {
        const paneId = String(params.pane_id ?? '');
        const state = this.panes.get(paneId);
        if (!state) return this.sendErr(socket, req.id, 'pane_not_found', `Unknown pane: ${paneId}`);
        return this.sendOk(socket, req.id, { type: 'pane_info', pane: state.pane });
      }
      case 'workspace.close': {
        const wsId = String(params.workspace_id ?? '');
        this.workspaces.delete(wsId);
        for (const [paneId, state] of [...this.panes.entries()]) {
          if (state.workspace.workspace_id === wsId) this.panes.delete(paneId);
        }
        return this.sendOk(socket, req.id, { type: 'workspace_info', workspace: { workspace_id: wsId } });
      }
      case 'pane.close': {
        const paneId = String(params.pane_id ?? '');
        const state = this.panes.get(paneId);
        this.panes.delete(paneId);
        if (state) {
          this.broadcastEvent('pane.closed', { type: 'pane_closed', pane_id: paneId, workspace_id: state.workspace.workspace_id }, paneId);
        }
        return this.sendOk(socket, req.id, { type: 'pane_info', pane: { pane_id: paneId } });
      }
      case 'agent.list':
        return this.sendOk(socket, req.id, {
          type: 'agent_list',
          agents: [...this.panes.values()].map(s => s.agent).filter(Boolean)
        });
      case 'agent.get': {
        const state = this.findTarget(String(params.target ?? ''));
        if (!state?.agent) return this.sendErr(socket, req.id, 'agent_not_found', `Unknown agent: ${params.target}`);
        return this.sendOk(socket, req.id, { type: 'agent_info', agent: state.agent });
      }
      case 'agent.start': {
        const paneId = String(params.pane_id ?? '');
        const state = this.panes.get(paneId);
        if (!state) return this.sendErr(socket, req.id, 'pane_not_found', `Unknown pane: ${paneId}`);
        if (this.remainingBusyStarts > 0) {
          this.remainingBusyStarts -= 1;
          return this.sendErr(socket, req.id, 'agent_pane_busy', `agent target pane ${paneId} is not an available shell`);
        }
        const name = String(params.name ?? `agent-${paneId}`);
        const kind = String(params.kind ?? 'claude');
        if (this.options.rejectAgentKinds?.has(kind)) {
          return this.sendErr(socket, req.id, 'invalid_params', `unknown variant \`${kind}\``);
        }
        const args = Array.isArray(params.args) ? params.args.map(String) : [];
        state.args = args;
        const pendingMs = this.options.launchPendingMs ?? 0;
        const startBlocked = Boolean(this.options.startBlocked);
        state.agent = {
          terminal_id: `term_${paneId}`,
          name,
          agent: kind,
          display_agent: kind,
          agent_status: startBlocked ? 'blocked' : pendingMs > 0 ? 'unknown' : 'idle',
          workspace_id: state.workspace.workspace_id,
          tab_id: state.pane.tab_id,
          pane_id: paneId,
          focused: false,
          ...(startBlocked
            ? { launch_pending: true, interactive_ready: false, state_labels: { blocked: 'Trust this folder?' } }
            : pendingMs > 0
              ? { launch_pending: true }
              : { interactive_ready: true }),
          completion_seq: 0,
          cwd: state.pane.cwd,
          revision: state.revision,
          ...(this.options.initialNativeSessionId
            ? {
                agent_session: {
                  source: 'hook',
                  agent: kind,
                  kind: 'session_id',
                  value: this.options.initialNativeSessionId
                }
              }
            : {})
        };
        if (pendingMs > 0) {
          setTimeout(() => {
            if (!state.agent) return;
            state.agent.launch_pending = false;
            state.agent.interactive_ready = true;
            state.agent.agent_status = 'idle';
            this.broadcastEvent('pane.agent_status_changed', {
              pane_id: paneId,
              workspace_id: state.workspace.workspace_id,
              agent_status: 'idle',
              agent: kind
            }, paneId);
          }, pendingMs);
        }
        return this.sendOk(socket, req.id, {
          type: 'agent_started',
          agent: state.agent,
          argv: [kind, ...args]
        });
      }
      case 'agent.prompt': {
        const state = this.findTarget(String(params.target ?? ''));
        if (!state?.agent) return this.sendErr(socket, req.id, 'agent_not_found', `Unknown agent: ${params.target}`);
        if (state.agent.agent_status === 'blocked') {
          return this.sendErr(socket, req.id, 'agent_blocked', 'Agent is blocked waiting for terminal input');
        }
        const text = String(params.text ?? '');
        state.receivedPrompts.push(text);
        state.agent.agent_status = 'working';
        this.sendOk(socket, req.id, { type: 'agent_prompted', agent: state.agent });
        this.broadcastEvent('pane.agent_status_changed', {
          pane_id: state.pane.pane_id,
          workspace_id: state.workspace.workspace_id,
          agent_status: 'working',
          agent: state.agent.agent
        }, state.pane.pane_id);
        if (this.options.onPrompt) {
          void Promise.resolve(this.options.onPrompt(state, text, this.helpers));
        } else {
          setTimeout(() => {
            this.helpers.appendOutput(state.pane.pane_id, `> ${text}\nReply to: ${text}`);
            this.helpers.setStatus(state.pane.pane_id, 'done');
          }, 25);
        }
        return;
      }
      case 'agent.read':
      case 'pane.read': {
        const target = String(params.target ?? params.pane_id ?? '');
        const state = this.findTarget(target);
        if (!state) return this.sendErr(socket, req.id, 'pane_not_found', `Unknown target: ${target}`);
        return this.sendOk(socket, req.id, {
          type: 'pane_read',
          read: {
            pane_id: state.pane.pane_id,
            workspace_id: state.workspace.workspace_id,
            tab_id: state.pane.tab_id,
            source: params.source ?? 'recent_unwrapped',
            format: params.format ?? 'text',
            text: state.buffer,
            revision: state.revision,
            truncated: false
          }
        });
      }
      case 'agent.send_keys':
      case 'pane.send_keys': {
        const target = String(params.target ?? params.pane_id ?? '');
        const state = this.findTarget(target);
        if (!state) return this.sendErr(socket, req.id, 'pane_not_found', `Unknown target: ${target}`);
        const keys = Array.isArray(params.keys) ? params.keys.map(String) : [];
        state.receivedKeys.push(keys);
        this.sendOk(socket, req.id, { type: 'pane_info', pane: state.pane });
        if (this.options.onSendKeys) {
          void Promise.resolve(this.options.onSendKeys(state, keys, this.helpers));
        }
        return;
      }
      case 'pane.send_text': {
        const state = this.findTarget(String(params.pane_id ?? ''));
        if (!state) return this.sendErr(socket, req.id, 'pane_not_found', `Unknown pane: ${params.pane_id}`);
        const text = String(params.text ?? '');
        state.receivedInputs.push({ text, keys: [] });
        if (this.options.onPaneInput) {
          this.sendOk(socket, req.id, { type: 'pane_info', pane: state.pane });
          void Promise.resolve(this.options.onPaneInput(state, { text, keys: [] }, this.helpers));
          return;
        }
        this.helpers.appendOutput(state.pane.pane_id, text);
        return this.sendOk(socket, req.id, { type: 'pane_info', pane: state.pane });
      }
      case 'pane.send_input': {
        const state = this.findTarget(String(params.pane_id ?? ''));
        if (!state) return this.sendErr(socket, req.id, 'pane_not_found', `Unknown pane: ${params.pane_id}`);
        const text = typeof params.text === 'string' ? params.text : '';
        const keys = Array.isArray(params.keys) ? params.keys.map(String) : [];
        state.receivedInputs.push({ text, keys });
        this.sendOk(socket, req.id, { type: 'pane_info', pane: state.pane });
        if (this.options.onPaneInput) {
          void Promise.resolve(this.options.onPaneInput(state, { text, keys }, this.helpers));
        } else if (text) {
          this.helpers.appendOutput(state.pane.pane_id, text);
        }
        return;
      }
      case 'events.subscribe': {
        const subs = Array.isArray(params.subscriptions) ? params.subscriptions as Array<{ pane_id?: string }> : [];
        const paneIds = new Set(subs.map(s => s.pane_id).filter((v): v is string => typeof v === 'string' && Boolean(v)));
        const entry = { socket, paneIds };
        this.subscribers.add(entry);
        socket.once('close', () => this.subscribers.delete(entry));
        return this.sendOk(socket, req.id, { type: 'subscription_started' });
      }
      default:
        return this.sendErr(socket, req.id, 'unknown_method', `Unsupported method: ${req.method}`);
    }
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.socketPath, () => resolve());
    });
    return this.socketPath;
  }

  async close(): Promise<void> {
    for (const sub of [...this.subscribers]) {
      sub.socket.destroy();
    }
    this.subscribers.clear();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
    rmSync(this.dir, { recursive: true, force: true });
  }
}
