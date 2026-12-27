import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRealAcpxHarness } from './_acpx-harness.js';

describe('L2-A: mid-turn crash resilience, stdout noise, >2MB tool_result & 403 model self-healing', () => {
  it('survives mid-turn exit(17) and SIGKILL without deadlocking the session and recovers on subsequent turn', async () => {
    const h = await createRealAcpxHarness({
      prefix: 'ad-l2a-crash-',
      scenario: {
        turns: [
          { match: 'crash-exit-17', exitCode: 17 },
          { match: 'crash-sigkill', killSelfSignal: 'SIGKILL' },
          { match: 'recover-ok', replyText: 'Recovered cleanly after crash' }
        ]
      }
    });

    try {
      const session = await h.runtime.start({ agentId: h.agent.id, cwd: h.dir });

      // 1. Mid-turn exit(17) fails observably without hanging
      await expect(h.runtime.send(session.id, 'crash-exit-17')).rejects.toThrow();
      const tasksAfter17 = await h.runtime.getTasks(session.id);
      expect(tasksAfter17.at(-1)?.status).toBe('failed');

      // 2. Session recovers cleanly on the very next turn
      const tRecover1 = await h.runtime.send(session.id, 'recover-ok');
      expect(tRecover1.status).toBe('completed');
      expect(tRecover1.finalText).toBe('Recovered cleanly after crash');

      // 3. Mid-turn SIGKILL also fails cleanly and recovers
      await expect(h.runtime.send(session.id, 'crash-sigkill')).rejects.toThrow();
      const tRecover2 = await h.runtime.send(session.id, 'recover-ok');
      expect(tRecover2.status).toBe('completed');
      expect(tRecover2.finalText).toBe('Recovered cleanly after crash');
    } finally {
      await h.cleanup();
    }
  });

  it('handles non-JSON stdout noise, truncated garbage frame & oversized >2MB tool_result cleanly', async () => {
    const h = await createRealAcpxHarness({
      prefix: 'ad-l2a-wire-noise-',
      scenario: {
        noiseBeforeInit: ['[debug] noisy banner before ACP init'],
        turns: [
          {
            match: 'noisy-large-turn',
            stdoutNoise: ['WARN: non-json stderr-like line on stdout'],
            truncatedFrame: true,
            updates: [
              {
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'big-tool-1',
                  title: 'Dump large log',
                  kind: 'read',
                  status: 'in_progress'
                }
              },
              {
                largePayloadBytes: 2_200_000,
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'big-tool-1',
                  status: 'completed'
                }
              }
            ],
            replyText: 'Completed after 2.2MB tool output'
          }
        ]
      }
    });

    try {
      const session = await h.runtime.start({ agentId: h.agent.id, cwd: h.dir });
      const task = await h.runtime.send(session.id, 'noisy-large-turn');
      expect(task.status).toBe('completed');
      expect(task.finalText).toBe('Completed after 2.2MB tool output');

      const events = await h.runtime.getEvents(session.id);
      const toolResult = events.find(e => e.type === 'tool_result' && (e.data as any)?.id === 'big-tool-1');
      expect(toolResult).toBeDefined();
      expect(String((toolResult?.data as any)?.output ?? '').length).toBeGreaterThan(2_000_000);
    } finally {
      await h.cleanup();
    }
  });

  it('self-heals when advertised model catalog drops a persisted model or gateway returns 403 model unavailable', async () => {
    const h = await createRealAcpxHarness({
      prefix: 'ad-l2a-403-heal-',
      agentId: 'claude',
      agentOverrides: { model: 'ep-retired-model' },
      scenario: {
        configOptions: [
          {
            id: 'model',
            category: 'model',
            type: 'select',
            name: 'Model',
            currentValue: 'sonnet-fallback',
            options: [{ value: 'sonnet-fallback', name: 'Sonnet Fallback' }]
          }
        ],
        rejectConfigValues: {
          model: {
            'ep-retired-model': {
              code: -32603,
              message: 'Internal error',
              data: {
                details: "API error: 403 The requested model 'ep-retired-model' is not available for this API key"
              }
            }
          }
        },
        defaultTurn: { replyText: 'Served by {{model}}' }
      }
    });

    try {
      const session = await h.runtime.start({ agentId: h.agent.id, cwd: h.dir, model: 'ep-retired-model' });
      const task = await h.runtime.send(session.id, 'hello after 403 fallback');
      expect(task.status).toBe('completed');
      expect(task.finalText).toContain('Served by');

      const events = await h.runtime.getEvents(session.id);
      const fallback = events.find(e => e.type === 'status' && (e.data as any)?.state === 'model_fallback');
      expect(fallback).toBeDefined();
      expect((fallback?.data as any)?.rejectedModel).toBe('ep-retired-model');
    } finally {
      await h.cleanup();
    }

    // Also test dormant catalog shrink via modelsFile
    const hCatalog = await createRealAcpxHarness({
      prefix: 'ad-l2a-catalog-shrink-',
      agentOverrides: { model: 'sonnet[1m]' },
      scenario: {
        defaultTurn: { replyText: 'ActiveModel:{{model}}' }
      }
    });
    const modelsFile = join(hCatalog.dir, 'models.txt');
    await writeFile(modelsFile, 'default,sonnet[1m],sonnet,opus', 'utf8');
    await hCatalog.writeScenario({
      modelsFile,
      defaultTurn: { replyText: 'ActiveModel:{{model}}' }
    });

    try {
      const session = await hCatalog.runtime.start({ agentId: hCatalog.agent.id, cwd: hCatalog.dir, model: 'sonnet[1m]' });
      const t1 = await hCatalog.runtime.send(session.id, 'before upgrade');
      expect(t1.finalText).toContain('ActiveModel:sonnet[1m]');

      // Hibernate, shrink advertised models, wake and send -> falls back to sonnet cleanly
      await hCatalog.runtime.stop(session.id);
      await writeFile(modelsFile, 'default,sonnet,opus', 'utf8');
      await hCatalog.runtime.resume(session.id);

      const t2 = await hCatalog.runtime.send(session.id, 'after upgrade');
      expect(t2.status).toBe('completed');
      expect(t2.finalText).toContain('ActiveModel:sonnet');
    } finally {
      await hCatalog.cleanup();
    }
  });
});
