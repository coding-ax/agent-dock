import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import type { AgentConfig } from '@agent-dock/agent-dock-shared';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const SCRIPTED_ACP_AGENT = resolve(REPO_ROOT, 'tests/fixtures/scripted-acp-agent.mjs');

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readRecordedPids(pidFile: string): number[] {
  if (!existsSync(pidFile)) return [];
  return [...new Set(
    readFileSync(pidFile, 'utf8')
      .split(/\r?\n/)
      .map(line => Number(line.trim()))
      .filter(pid => Number.isInteger(pid) && pid > 0)
  )];
}

export async function waitForAllPidsExited(pidFile: string, timeoutMs = 4_000): Promise<number[]> {
  const pids = readRecordedPids(pidFile);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pids.every(pid => !isPidAlive(pid))) return pids;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  const alive = pids.filter(isPidAlive);
  if (alive.length > 0) {
    for (const pid of alive) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
    }
    throw new Error(`Zombie child process(es) still alive after shutdown: ${alive.join(', ')}`);
  }
  return pids;
}

export interface WireTraceEntry {
  ts: string;
  dir: 'in' | 'out';
  pid: number;
  msg: Record<string, any>;
}

export function readWireTrace(wireTracePath: string): WireTraceEntry[] {
  if (!existsSync(wireTracePath)) return [];
  return readFileSync(wireTracePath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => JSON.parse(line) as WireTraceEntry);
}

export function appendTrigger(triggerFile: string, cmd: Record<string, unknown>): void {
  appendFileSync(triggerFile, `${JSON.stringify(cmd)}\n`, 'utf8');
}

export async function waitForCondition(predicate: () => Promise<boolean> | boolean, timeoutMs = 8_000, intervalMs = 30): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

export interface AcpxHarnessOptions {
  prefix?: string;
  agentId?: string;
  agentOverrides?: Partial<AgentConfig>;
  scenario?: Record<string, unknown>;
}

/**
 * Full real-process L2-A harness:
 *   AgentDockRuntime -> AcpxExecutionEngine -> AcpxAdapter -> real acpx -> scripted-acp-agent.mjs
 *   backed by a real temporary SQLite database file on disk.
 */
export async function createRealAcpxHarness(options: AcpxHarnessOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(), options.prefix ?? 'ad-l2a-'));
  const dbPath = join(dir, 'agentdock.db');
  const scenarioPath = join(dir, 'scenario.json');
  const wireTracePath = join(dir, 'wire-trace.jsonl');
  const pidFilePath = join(dir, 'child-pids.txt');
  const triggerFilePath = join(dir, 'trigger.jsonl');
  const sessionStateFile = join(dir, 'sessions-state.json');

  const scenario = {
    ...(options.scenario ?? {}),
    wireTracePath,
    pidFilePath,
    triggerFilePath,
    sessionStateFile
  };
  await writeFile(scenarioPath, `${JSON.stringify(scenario, null, 2)}\n`, 'utf8');

  const agent: AgentConfig = {
    id: options.agentId ?? 'scripted-acp',
    name: 'Scripted ACP',
    command: process.execPath,
    args: [SCRIPTED_ACP_AGENT],
    protocol: 'acp',
    cwd: dir,
    env: {
      SCRIPTED_ACP_SCENARIO: scenarioPath,
      SCRIPTED_ACP_WIRE_TRACE: wireTracePath,
      SCRIPTED_ACP_PID_FILE: pidFilePath,
      SCRIPTED_ACP_TRIGGER_FILE: triggerFilePath,
      SCRIPTED_ACP_SESSION_STATE_FILE: sessionStateFile,
      ...(options.agentOverrides?.env ?? {})
    },
    permissionMode: 'full-trust',
    timeout: 20,
    capabilities: { pause: false, resume: true },
    builtin: false,
    ...options.agentOverrides
  };

  // Ensure env preserves scenario pointers even when agentOverrides specifies custom env
  agent.env = {
    SCRIPTED_ACP_SCENARIO: scenarioPath,
    SCRIPTED_ACP_WIRE_TRACE: wireTracePath,
    SCRIPTED_ACP_PID_FILE: pidFilePath,
    SCRIPTED_ACP_TRIGGER_FILE: triggerFilePath,
    SCRIPTED_ACP_SESSION_STATE_FILE: sessionStateFile,
    ...(options.agentOverrides?.env ?? {})
  };

  const repos = createRepositories(dbPath);
  const runtime = new AgentDockRuntime(repos, {
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true })
  });
  await runtime.initialize([agent]);

  const writeScenario = async (next: Record<string, unknown>) => {
    await writeFile(
      scenarioPath,
      `${JSON.stringify({ ...next, wireTracePath, pidFilePath, triggerFilePath, sessionStateFile }, null, 2)}\n`,
      'utf8'
    );
  };

  const cleanup = async () => {
    try {
      await runtime.shutdown();
    } catch { /* ignore */ }
    try {
      repos.close();
    } catch { /* ignore */ }
    try {
      await waitForAllPidsExited(pidFilePath, 3_500);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  return {
    dir,
    dbPath,
    scenarioPath,
    wireTracePath,
    pidFilePath,
    triggerFilePath,
    sessionStateFile,
    agent,
    repos,
    runtime,
    writeScenario,
    cleanup
  };
}
