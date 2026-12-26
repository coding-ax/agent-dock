import { homedir } from 'node:os';
import { join } from 'node:path';
import { readEnvString } from '@agent-dock/agent-dock-shared';

/**
 * Wire protocol definitions aligned 1:1 with `herdrdev/herdr` v0.9.5 Unix Socket NDJSON API
 * (`src/api/schema.rs`, `agents.rs`, `events.rs`, `panes.rs`, `workspaces.rs`, `response.rs`).
 */

export type HerdrAgentStatus = 'idle' | 'working' | 'blocked' | 'done' | 'unknown';
export type HerdrReadSource = 'visible' | 'recent' | 'recent_unwrapped' | 'detection';
export type HerdrReadFormat = 'text' | 'ansi';
export type HerdrSplitDirection = 'right' | 'down';

export interface HerdrRequest<TParams = Record<string, unknown>> {
  id: string;
  method: string;
  params: TParams;
}

export interface HerdrErrorBody {
  code: string;
  message: string;
}

export interface HerdrSuccessResponse<TResult = Record<string, unknown>> {
  id: string;
  result: TResult & { type: string };
}

export interface HerdrErrorResponse {
  id: string;
  error: HerdrErrorBody;
}

export interface HerdrAgentSessionInfo {
  source: string;
  agent: string;
  kind: string;
  value: string;
}

export interface HerdrWorkspaceInfo {
  workspace_id: string;
  number: number;
  label: string;
  focused: boolean;
  pane_count: number;
  tab_count: number;
  active_tab_id: string;
  agent_status: HerdrAgentStatus;
  tokens?: Record<string, string>;
}

export interface HerdrTabInfo {
  tab_id: string;
  workspace_id: string;
  label?: string;
  focused?: boolean;
}

export interface HerdrPaneInfo {
  pane_id: string;
  workspace_id: string;
  tab_id: string;
  focused?: boolean;
  label?: string;
  title?: string;
  terminal_title?: string;
  terminal_title_stripped?: string;
  agent?: string;
  display_agent?: string;
  agent_status?: HerdrAgentStatus;
  agent_session?: HerdrAgentSessionInfo;
  cwd?: string;
  foreground_cwd?: string;
  revision?: number;
}

export interface HerdrAgentInfo {
  terminal_id: string;
  name?: string;
  agent?: string;
  title?: string;
  terminal_title?: string;
  terminal_title_stripped?: string;
  display_agent?: string;
  agent_status: HerdrAgentStatus;
  screen_detection_skipped?: boolean;
  state_labels?: Record<string, string>;
  tokens?: Record<string, string>;
  agent_session?: HerdrAgentSessionInfo;
  workspace_id: string;
  tab_id: string;
  pane_id: string;
  focused: boolean;
  launch_pending?: boolean;
  interactive_ready?: boolean;
  state_change_seq?: number;
  completion_seq?: number;
  cwd?: string;
  foreground_cwd?: string;
  revision: number;
}

export interface HerdrPaneReadResult {
  pane_id: string;
  workspace_id: string;
  tab_id: string;
  source: HerdrReadSource;
  format: HerdrReadFormat;
  text: string;
  revision: number;
  truncated: boolean;
}

export interface HerdrSessionSnapshot {
  workspaces?: HerdrWorkspaceInfo[];
  tabs?: HerdrTabInfo[];
  panes?: HerdrPaneInfo[];
  agents?: HerdrAgentInfo[];
  [key: string]: unknown;
}

export interface HerdrPongResult {
  type: 'pong';
  version: string;
  protocol: number;
  capabilities?: Record<string, unknown>;
}

export type HerdrSubscriptionSpec =
  | { type: 'pane.agent_status_changed'; pane_id: string; agent_status?: HerdrAgentStatus }
  | { type: 'pane.agent_detected' }
  | { type: 'pane.exited' }
  | { type: 'pane.closed' }
  | { type: 'pane.updated' }
  | {
      type: 'pane.output_matched';
      pane_id: string;
      source: HerdrReadSource;
      lines?: number;
      match: { type: 'substring' | 'regex'; value: string };
      strip_ansi?: boolean;
    };

export interface HerdrPaneAgentStatusChangedData {
  type?: 'pane_agent_status_changed';
  pane_id: string;
  workspace_id: string;
  agent_status: HerdrAgentStatus;
  agent?: string;
  title?: string;
  display_agent?: string;
  state_labels?: Record<string, string>;
}

export interface HerdrPaneExitedData {
  type?: 'pane_exited';
  pane_id: string;
  workspace_id: string;
}

export interface HerdrPaneClosedData {
  type?: 'pane_closed';
  pane_id: string;
  workspace_id: string;
}

export interface HerdrPaneAgentDetectedData {
  type?: 'pane_agent_detected';
  pane_id: string;
  workspace_id: string;
  agent?: string;
  released?: boolean;
  final_status?: HerdrAgentStatus;
}

export interface HerdrPaneUpdatedData {
  type?: 'pane_updated';
  pane: HerdrPaneInfo;
}

export interface HerdrPaneOutputMatchedData {
  pane_id: string;
  matched_line: string;
  read: HerdrPaneReadResult;
}

export interface HerdrEventEnvelope {
  event: string;
  data: Record<string, unknown>;
}

export interface ResolveHerdrSocketPathOptions {
  socketPath?: string;
  sessionName?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Resolves the Herdr Unix domain socket path according to `herdrdev/herdr` v0.9.5 rules:
 * 1) Explicit `socketPath` option
 * 2) `HERDR_SOCKET_PATH` environment variable (only when no explicit sessionName overrides)
 * 3) Named session: `<configBase>/herdr/sessions/<sessionName>/herdr.sock`
 * 4) Shared default session: `<configBase>/herdr/herdr.sock` (typically `~/.config/herdr/herdr.sock`)
 */
export function resolveHerdrSocketPath(options: ResolveHerdrSocketPathOptions = {}): string {
  const explicit = options.socketPath?.trim();
  if (explicit) return explicit;
  const env = options.env ?? process.env;
  const sessionName = options.sessionName?.trim();
  const envSocketPath = !sessionName ? readEnvString('HERDR_SOCKET_PATH', env) : undefined;
  if (envSocketPath) {
    return envSocketPath;
  }
  const home = options.homeDir ?? env.HOME ?? homedir();
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, '.config');
  if (sessionName) {
    return join(xdgConfig, 'herdr', 'sessions', sessionName, 'herdr.sock');
  }
  return join(xdgConfig, 'herdr', 'herdr.sock');
}
