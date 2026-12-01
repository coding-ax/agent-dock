import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it } from 'vitest';
import type { Session } from './api';
import { I18nProvider, resetLocaleForTest } from './i18n';
import { TraceExportDialog } from './TraceExportDialog';
import {
  buildTraceExportUrl,
  fallbackTraceFilename,
  getTraceRedactionRuleSpecs,
  isSessionTraceInProgress,
  localeToTraceLang,
  parseContentDispositionFilename,
  toggleTraceRedactionRule,
  TRACE_REDACTION_RULE_IDS
} from './trace-export-model';

const CJK_RE = /[\u4e00-\u9fff]/;
const here = dirname(fileURLToPath(import.meta.url));

const sampleSession: Session = {
  id: 'ses_export_1',
  agentId: 'codex',
  state: 'idle',
  cwd: '/Users/me/repo',
  title: 'Export Trace UX Demo',
  runId: 'run_1',
  createdAt: '2026-12-01T08:00:00.000Z',
  updatedAt: '2026-12-01T08:10:00.000Z'
};

afterEach(() => {
  resetLocaleForTest('system', 'zh-CN');
});

describe('trace-export-model', () => {
  it('builds trace export URLs with default redaction, custom rule subsets, raw mode, and backward-compatible task scope', () => {
    expect(buildTraceExportUrl({
      sessionId: 'ses_1',
      format: 'md',
      lang: 'zh'
    })).toBe('/api/sessions/ses_1/trace/export?scope=session&format=md&lang=zh');

    expect(buildTraceExportUrl({
      sessionId: 'ses_1',
      format: 'json',
      lang: 'en',
      redact: true,
      redactRules: ['tokens', 'urls']
    })).toBe('/api/sessions/ses_1/trace/export?scope=session&format=json&lang=en&redactRules=tokens%2Curls');

    expect(buildTraceExportUrl({
      sessionId: 'ses_1',
      format: 'md',
      lang: 'zh',
      redact: false
    })).toBe('/api/sessions/ses_1/trace/export?scope=session&format=md&lang=zh&redact=false');

    // Empty rules set resolves cleanly to redact=false
    expect(buildTraceExportUrl({
      sessionId: 'ses_1',
      format: 'md',
      lang: 'zh',
      redact: true,
      redactRules: []
    })).toBe('/api/sessions/ses_1/trace/export?scope=session&format=md&lang=zh&redact=false');

    // Full rule selection omits redundant redactRules param
    expect(buildTraceExportUrl({
      sessionId: 'ses_1',
      format: 'md',
      lang: 'zh',
      redact: true,
      redactRules: [...TRACE_REDACTION_RULE_IDS]
    })).toBe('/api/sessions/ses_1/trace/export?scope=session&format=md&lang=zh');

    // Server/CLI task scope helper stays backward-compatible
    expect(buildTraceExportUrl({
      sessionId: 'ses_1',
      scope: 'task',
      taskId: 'task_42',
      format: 'json',
      lang: 'en'
    })).toBe('/api/sessions/ses_1/trace/export?scope=task&format=json&lang=en&taskId=task_42');
  });

  it('toggles redaction rules in canonical order and provides clear bilingual rule specs with examples', () => {
    const afterRemove = toggleTraceRedactionRule(TRACE_REDACTION_RULE_IDS, 'headers');
    expect(afterRemove).toEqual(['tokens', 'urls', 'fields']);
    const afterAdd = toggleTraceRedactionRule(afterRemove, 'headers');
    expect(afterAdd).toEqual(['tokens', 'headers', 'urls', 'fields']);

    const zhSpecs = getTraceRedactionRuleSpecs('zh-CN');
    const enSpecs = getTraceRedactionRuleSpecs('en-US');
    expect(zhSpecs.map(s => s.id)).toEqual(['tokens', 'headers', 'urls', 'fields']);
    expect(enSpecs.map(s => s.id)).toEqual(['tokens', 'headers', 'urls', 'fields']);
    for (const spec of [...zhSpecs, ...enSpecs]) {
      expect(spec.title.length).toBeGreaterThan(2);
      expect(spec.description.length).toBeGreaterThan(10);
      expect(spec.before.length).toBeGreaterThan(4);
      expect(spec.after).toContain('[REDACTED]');
    }
    for (const spec of enSpecs) {
      expect(CJK_RE.test(`${spec.title} ${spec.description} ${spec.before} ${spec.after}`)).toBe(false);
    }
  });

  it('parses Content-Disposition filenames, locale lang, session in-progress state, and raw fallback filenames', () => {
    expect(parseContentDispositionFilename('attachment; filename="agent-dock-trace-ses_1.md"', 'fb.md')).toBe('agent-dock-trace-ses_1.md');
    expect(parseContentDispositionFilename("attachment; filename*=UTF-8''trace%20file.json", 'fb.json')).toBe('trace file.json');
    expect(parseContentDispositionFilename('attachment; filename=bare-trace.md', 'fb.md')).toBe('bare-trace.md');
    expect(parseContentDispositionFilename(null, 'fb.md')).toBe('fb.md');

    expect(localeToTraceLang('zh-CN')).toBe('zh');
    expect(localeToTraceLang('en-US')).toBe('en');

    expect(isSessionTraceInProgress({ state: 'thinking' }, [])).toBe(true);
    expect(isSessionTraceInProgress({ state: 'idle' }, [{ status: 'running' }])).toBe(true);
    expect(isSessionTraceInProgress({ state: 'idle' }, [{ status: 'completed' }])).toBe(false);

    expect(fallbackTraceFilename({ sessionId: 'ses_1', format: 'md' })).toBe('agent-dock-trace-ses_1.md');
    expect(fallbackTraceFilename({ sessionId: 'ses_1', format: 'json', redacted: false })).toBe('agent-dock-trace-ses_1-raw.json');
  });
});

describe('TraceExportDialog minimalist whole-session UI & timeline cleanup', () => {
  function renderDialog(locale: 'zh-CN' | 'en-US', session: Session = sampleSession) {
    resetLocaleForTest(locale, locale);
    const qc = new QueryClient();
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          I18nProvider,
          { locale },
          createElement(TraceExportDialog, { session, onClose: () => undefined })
        )
      )
    );
  }

  it('renders whole-session dialog without per-turn scope picker, showing all 4 transparent redaction rules and intact-data note', () => {
    const html = renderDialog('zh-CN');
    expect(html).toContain('导出会话 Trace');
    expect(html).toContain('Markdown');
    expect(html).toContain('JSON');
    expect(html).toContain('data-testid="trace-redact-toggle"');
    expect(html).toContain('data-testid="trace-redact-rule-tokens"');
    expect(html).toContain('data-testid="trace-redact-rule-headers"');
    expect(html).toContain('data-testid="trace-redact-rule-urls"');
    expect(html).toContain('data-testid="trace-redact-rule-fields"');
    expect(html).toContain('Bearer [REDACTED]');
    expect(html).toContain('data-testid="trace-redact-intact-note"');
    expect(html).toContain('input_tokens');
    // Removed per-turn scope switching UI
    expect(html).not.toContain('data-testid="trace-scope-task"');
    expect(html).not.toContain('data-testid="trace-scope-session"');
    expect(html).not.toContain('data-testid="trace-task-list"');
    expect(html).not.toContain('单轮任务');
  });

  it('renders clean English dialog with zero CJK leakage and shows in-progress badge for running sessions', () => {
    const html = renderDialog('en-US', { ...sampleSession, state: 'thinking' });
    expect(html).toContain('Export Session Trace');
    expect(html).toContain('Automatic Redaction');
    expect(html).toContain('data-testid="trace-export-inprogress-badge"');
    expect(html).toContain('data-testid="trace-export-inprogress-notice"');
    expect(CJK_RE.test(html)).toBe(false);
  });

  it('keeps timeline and trajectory free of scattered per-turn export buttons while preserving restrained session-level entries', () => {
    const timelineItems = readFileSync(join(here, 'TimelineItems.tsx'), 'utf8');
    const sendTimeHint = readFileSync(join(here, 'SendTimeHint.tsx'), 'utf8');
    const requestTrajectory = readFileSync(join(here, 'RequestTrajectory.tsx'), 'utf8');
    const sessionPane = readFileSync(join(here, 'SessionPane.tsx'), 'utf8');
    const rawLogPanel = readFileSync(join(here, 'RawLogPanel.tsx'), 'utf8');
    const contextMenu = readFileSync(join(here, 'session-context-menu.ts'), 'utf8');

    expect(timelineItems).not.toContain('turn-export-trace-btn');
    expect(sendTimeHint).not.toContain('turn-export-trace-btn');
    expect(requestTrajectory).not.toContain('trajectory-round-export-btn');
    expect(sessionPane).not.toContain('handleExportTurnTrace');

    // Session-level restrained entries remain wired
    expect(sessionPane).toContain("id: 'export-trace'");
    expect(rawLogPanel).toContain('data-testid="raw-log-export-trace-btn"');
    expect(contextMenu).toContain("action: 'export-trace'");
  });
});
