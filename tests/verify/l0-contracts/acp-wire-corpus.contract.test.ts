import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { AcpIdleAsyncBridge, normalizeAcpxEvent, type AcpIdleAsyncUpdateData } from '@agent-dock/agent-dock-acp-client';
import {
  findUnrecoveredStatusFailure,
  isPollutedAgentTitle,
  pickFinalAssistantText,
  unresolvedToolCallsAfterAnswer,
  type TurnOutcomeEntry
} from '@agent-dock/agent-dock-shared';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const CORPUS_DIR = resolve(REPO_ROOT, 'tests/fixtures/acp-wire-corpus');
const sharedRequire = createRequire(resolve(REPO_ROOT, 'packages/shared/package.json'));
const { z } = sharedRequire('zod') as { z: typeof import('zod').z };

const normalizedEventSchema = z.object({
  type: z.enum(['text', 'thinking', 'tool_call', 'tool_result', 'status', 'permission_request', 'error', 'completed', 'raw_terminal', 'session_title', 'turn_usage', 'engine_meta', 'idle_async_update']),
  data: z.record(z.string(), z.unknown())
});

const idleAsyncUpdateSchema = z.object({
  acpSessionId: z.string().min(1),
  outcome: z.enum(['failed', 'completed', 'update']),
  reason: z.enum(['debounce', 'terminal', 'max_wait', 'new_turn', 'stop']),
  text: z.string(),
  summary: z.string().min(1),
  error: z.string().optional(),
  tools: z.array(z.object({
    id: z.string().optional(),
    name: z.string(),
    status: z.enum(['pending', 'running', 'completed', 'failed']),
    output: z.string().optional()
  })),
  fingerprint: z.string().min(8),
  chunkCount: z.number().int().positive(),
  firstReceivedAt: z.string().min(1),
  flushedAt: z.string().min(1)
});

interface CorpusEntry {
  id: string;
  kind: 'normalize' | 'title_guard' | 'turn_outcome' | 'idle_async';
  input?: unknown;
  expected?: Record<string, unknown> | null;
  absentDataKeys?: string[];
  title?: string;
  shouldReject?: boolean;
  events?: TurnOutcomeEntry[];
  expectedFinalText?: string;
  expectedUnresolvedAfterAnswer?: string[];
  expectedFailure?: boolean;
  activeSessionId?: string;
  frames?: Array<{ direction: 'inbound' | 'outbound'; message: unknown }>;
  expectedUpdates?: number;
  expectedOutcome?: 'failed' | 'completed' | 'update';
  mustContain?: string;
  mustNotContain?: string;
}

function loadCorpusEntries(): Array<{ file: string; entry: CorpusEntry }> {
  const files = readdirSync(CORPUS_DIR).filter(name => name.endsWith('.jsonl')).sort();
  const rows: Array<{ file: string; entry: CorpusEntry }> = [];
  for (const file of files) {
    const raw = readFileSync(join(CORPUS_DIR, file), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      rows.push({ file, entry: JSON.parse(trimmed) as CorpusEntry });
    }
  }
  return rows;
}

describe('L0 contract: multi-vendor ACP wire corpus schema & normalization invariants', () => {
  const corpus = loadCorpusEntries();

  it('loads a non-empty multi-file golden corpus with unique case IDs', () => {
    expect(corpus.length).toBeGreaterThanOrEqual(25);
    const ids = corpus.map(row => row.entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('validates all normalizeAcpxEvent golden cases with strict Zod output schema', () => {
    const cases = corpus.filter(row => row.entry.kind === 'normalize');
    expect(cases.length).toBeGreaterThanOrEqual(20);

    for (const { file, entry } of cases) {
      const actual = normalizeAcpxEvent(entry.input as any);
      if (entry.expected === null) {
        expect(actual, `${file}:${entry.id} expected undefined`).toBeUndefined();
        continue;
      }
      expect(actual, `${file}:${entry.id} expected normalized event`).toBeDefined();
      const parsed = normalizedEventSchema.safeParse(actual);
      expect(parsed.success, `${file}:${entry.id} schema validation failed: ${parsed.success ? '' : parsed.error.message}`).toBe(true);
      expect(actual, `${file}:${entry.id} output mismatch`).toMatchObject(entry.expected!);
      for (const absentKey of entry.absentDataKeys ?? []) {
        expect(actual!.data, `${file}:${entry.id} must not fabricate data.${absentKey}`).not.toHaveProperty(absentKey);
      }
    }
  });

  it('validates session title envelope-pollution guards (#146)', () => {
    const cases = corpus.filter(row => row.entry.kind === 'title_guard');
    expect(cases.length).toBeGreaterThanOrEqual(3);

    for (const { file, entry } of cases) {
      expect(
        isPollutedAgentTitle(entry.title!),
        `${file}:${entry.id} title pollution classification mismatch`
      ).toBe(entry.shouldReject);
    }
  });

  it('validates turn outcome resolution (final text, unresolved tools, unrecovered stream errors)', () => {
    const cases = corpus.filter(row => row.entry.kind === 'turn_outcome');
    expect(cases.length).toBeGreaterThanOrEqual(4);

    for (const { file, entry } of cases) {
      const events = entry.events!;
      const failure = findUnrecoveredStatusFailure(events);
      expect(Boolean(failure), `${file}:${entry.id} unrecovered failure mismatch`).toBe(Boolean(entry.expectedFailure));
      expect(
        unresolvedToolCallsAfterAnswer(events),
        `${file}:${entry.id} unresolved tools mismatch`
      ).toEqual(entry.expectedUnresolvedAfterAnswer ?? []);
      if (!entry.expectedFailure) {
        expect(
          pickFinalAssistantText(events),
          `${file}:${entry.id} finalText mismatch`
        ).toBe(entry.expectedFinalText);
      }
    }
  });

  it('validates AcpIdleAsyncBridge golden wire frames with redaction, filtering & Zod schema', () => {
    const cases = corpus.filter(row => row.entry.kind === 'idle_async');
    expect(cases.length).toBeGreaterThanOrEqual(3);

    vi.useFakeTimers();
    try {
      for (const { file, entry } of cases) {
        const updates: AcpIdleAsyncUpdateData[] = [];
        const bridge = new AcpIdleAsyncBridge({
          debounceMs: 100,
          maxWaitMs: 500,
          onUpdate: update => updates.push(update)
        });
        bridge.setActiveSessionId(entry.activeSessionId!);
        bridge.setReady(true);
        for (const frame of entry.frames ?? []) {
          bridge.observeWireMessage(frame.direction, frame.message);
        }
        vi.advanceTimersByTime(600);
        bridge.flush('stop');

        expect(updates.length, `${file}:${entry.id} update count mismatch`).toBe(entry.expectedUpdates);
        for (const update of updates) {
          const parsed = idleAsyncUpdateSchema.safeParse(update);
          expect(parsed.success, `${file}:${entry.id} idle update schema mismatch: ${parsed.success ? '' : parsed.error.message}`).toBe(true);
        }
        if (updates.length > 0) {
          const first = updates[0]!;
          if (entry.expectedOutcome) {
            expect(first.outcome, `${file}:${entry.id} outcome mismatch`).toBe(entry.expectedOutcome);
          }
          const combined = JSON.stringify(first);
          if (entry.mustContain) {
            expect(combined, `${file}:${entry.id} missing expected content`).toContain(entry.mustContain);
          }
          if (entry.mustNotContain) {
            expect(combined, `${file}:${entry.id} leaked forbidden secret`).not.toContain(entry.mustNotContain);
          }
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
