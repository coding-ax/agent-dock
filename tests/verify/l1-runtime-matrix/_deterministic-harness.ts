import { vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import type { AgentConfig, RuntimeTurnEvent, Session, ToolRiskPolicy } from '@agent-dock/agent-dock-shared';
import type { AcpSteerResult } from '@agent-dock/agent-dock-acp-client';
import {
  AgentDockRuntime,
  type AgentDriver,
  type RuntimeDriverEvent,
  type RuntimeOptions
} from '@agent-dock/agent-dock-runtime';

export function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function makeMockAgent(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: 'mock',
    name: 'Mock Agent',
    command: process.execPath,
    args: [],
    protocol: 'acp',
    cwd: process.cwd(),
    model: 'model-a',
    env: {},
    permissionMode: 'full-trust',
    timeout: 60,
    capabilities: { pause: false, resume: true },
    builtin: false,
    ...overrides
  };
}

export interface DeterministicTurnContext {
  prompt: string;
  turnIndex: number;
  driverInstanceIndex: number;
  emit(event: RuntimeDriverEvent): void;
  exit(code: number | null): void;
  sessionId: string;
  agent: AgentConfig;
}

export interface DeterministicHarnessOptions {
  agents?: AgentConfig[];
  onStart?: (ctx: { agent: AgentConfig; sessionId: string; resumeSessionId?: string; driverInstanceIndex: number }) => Promise<void> | void;
  onSend?: (ctx: DeterministicTurnContext) => Promise<void> | void;
  onStop?: (ctx: { options?: { discardSession?: boolean }; driverInstanceIndex: number }) => Promise<void> | void;
  onInterrupt?: (ctx: { driverInstanceIndex: number }) => Promise<void> | void;
  onSetModel?: (model: string, ctx: { driverInstanceIndex: number }) => Promise<'switched' | 'recycled' | 'rebuilt' | void> | 'switched' | 'recycled' | 'rebuilt' | void;
  onSteerMidTurn?: (prompt: string, ctx: { driverInstanceIndex: number }) => Promise<AcpSteerResult> | AcpSteerResult;
  supportsMidTurnSteering?: boolean | (() => boolean | undefined);
  streamCoalesce?: RuntimeOptions['streamCoalesce'];
  driverIdleTimeoutMs?: number;
  sessionEnvironment?: RuntimeOptions['sessionEnvironment'];
  sessionPrompt?: RuntimeOptions['sessionPrompt'];
  createSystemPrompt?: RuntimeOptions['createSystemPrompt'];
}

export interface DeterministicDriverRecord {
  index: number;
  sessionId: string;
  agent: AgentConfig;
  resumeSessionId?: string;
  driver: AgentDriver;
  emit: (event: RuntimeDriverEvent) => void;
  exit: (code: number | null) => void;
  stopCalls: Array<{ discardSession?: boolean } | undefined>;
  sentPrompts: string[];
  riskPolicies: Array<ToolRiskPolicy | undefined>;
}

export function createL1RuntimeHarness(options: DeterministicHarnessOptions = {}) {
  const repos = createRepositories(':memory:');
  const drivers: DeterministicDriverRecord[] = [];
  const allPrompts: string[] = [];
  const turnEvents: RuntimeTurnEvent[] = [];
  let globalTurnIndex = 0;

  const runtime = new AgentDockRuntime(repos, {
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    driverFactory: (agent, _protocol, onEvent, onExit, sessionId, factoryOptions) => {
      const index = drivers.length;
      const resumeSessionId = typeof factoryOptions === 'string'
        ? factoryOptions
        : (factoryOptions as { resumeSessionId?: string } | undefined)?.resumeSessionId;
      let lastModelSwitchOutcome: 'switched' | 'recycled' | 'rebuilt' | undefined;
      let sessionRebuilt = false;
      const stopCalls: Array<{ discardSession?: boolean } | undefined> = [];
      const sentPrompts: string[] = [];
      const riskPolicies: Array<ToolRiskPolicy | undefined> = [];

      const driver: AgentDriver = {
        start: vi.fn(async () => {
          await options.onStart?.({ agent, sessionId, resumeSessionId, driverInstanceIndex: index });
        }),
        send: vi.fn(async (prompt: string) => {
          sentPrompts.push(prompt);
          allPrompts.push(prompt);
          const turnIndex = globalTurnIndex++;
          if (options.onSend) {
            await options.onSend({
              prompt,
              turnIndex,
              driverInstanceIndex: index,
              emit: onEvent,
              exit: onExit,
              sessionId,
              agent
            });
          } else {
            onEvent({ type: 'text', data: { text: `reply:${prompt}` } });
            onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
          }
        }),
        interrupt: vi.fn(async () => {
          await options.onInterrupt?.({ driverInstanceIndex: index });
        }),
        resume: vi.fn(async () => undefined),
        stop: vi.fn(async (stopOpts?: { discardSession?: boolean }) => {
          stopCalls.push(stopOpts);
          await options.onStop?.({ options: stopOpts, driverInstanceIndex: index });
        }),
        setModel: vi.fn(async (model: string) => {
          const outcome = await options.onSetModel?.(model, { driverInstanceIndex: index });
          if (outcome) lastModelSwitchOutcome = outcome;
        }),
        setReasoningEffort: vi.fn(async () => undefined),
        setPermissionMode: vi.fn(),
        setRiskPolicy: vi.fn((policy?: ToolRiskPolicy) => {
          riskPolicies.push(policy);
        }),
        supportsMidTurnSteering: options.supportsMidTurnSteering !== undefined
          ? () => (typeof options.supportsMidTurnSteering === 'function'
            ? options.supportsMidTurnSteering()
            : options.supportsMidTurnSteering)
          : undefined,
        steerMidTurn: options.onSteerMidTurn
          ? vi.fn(async (prompt: string) => options.onSteerMidTurn!(prompt, { driverInstanceIndex: index }))
          : undefined,
        consumeLastModelSwitchOutcome: () => {
          const out = lastModelSwitchOutcome;
          lastModelSwitchOutcome = undefined;
          return out;
        },
        consumeSessionRebuilt: () => {
          const flag = sessionRebuilt;
          sessionRebuilt = false;
          return flag;
        }
      };

      const record: DeterministicDriverRecord = {
        index,
        sessionId,
        agent,
        resumeSessionId,
        driver,
        emit: onEvent,
        exit: onExit,
        stopCalls,
        sentPrompts,
        riskPolicies
      };
      drivers.push(record);
      return driver;
    },
    streamCoalesce: options.streamCoalesce,
    driverIdleTimeoutMs: options.driverIdleTimeoutMs,
    sessionEnvironment: options.sessionEnvironment,
    sessionPrompt: options.sessionPrompt,
    createSystemPrompt: options.createSystemPrompt
  });

  runtime.onTurnEvent(ev => turnEvents.push(ev));

  const init = async () => {
    await runtime.initialize(options.agents ?? [makeMockAgent()]);
  };

  const cleanup = async () => {
    await runtime.shutdown().catch(() => undefined);
    repos.close();
  };

  return {
    repos,
    runtime,
    drivers,
    allPrompts,
    turnEvents,
    init,
    cleanup,
    latestDriver: (): DeterministicDriverRecord | undefined => drivers.at(-1),
    waitForCondition: async (predicate: () => Promise<boolean> | boolean, timeoutMs = 3_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error(`L1 waitForCondition timed out after ${timeoutMs}ms`);
    }
  };
}

export type L1RuntimeHarness = ReturnType<typeof createL1RuntimeHarness>;
export type { Session };
